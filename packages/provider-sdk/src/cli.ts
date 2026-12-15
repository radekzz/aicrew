import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { killTree, newProcTag, PROC_TAG_VAR, reapChildren, reapTagged } from "@aicrew/security";

/** Package registries and documentation hosts agents may reach from their sandbox. */
export const DEFAULT_ALLOWED_DOMAINS = [
  "registry.npmjs.org",
  "*.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "api.nuget.org",
  "*.nuget.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "cdn.playwright.dev",
  "playwright.download.prss.microsoft.com",
  "repo.maven.apache.org",
  "dl.google.com",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "packages.unity.com",
  "download.unity3d.com",
  "api.expo.dev",
  "nodejs.org",
  "developer.mozilla.org",
];

export function commandVersion(cmd: string, args = ["--version"]): string | null {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000, shell: platform() === "win32" });
    if (r.status !== 0) return null;
    return (r.stdout || r.stderr).trim().split("\n")[0] ?? null;
  } catch {
    return null;
  }
}

export interface CliOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  /** The CLI had delivered its final result but did not exit and was stopped: the result is valid, the exit code is not. */
  endedAfterResult: boolean;
}

export interface SpawnedCli {
  child: ChildProcess;
  done: Promise<CliOutcome>;
  /**
   * Call when the agent gave its final answer (again for every later one). A CLI waits for background
   * commands the agent left running, so a hung one (a game, a server) would hold the task until its
   * timeout. After `lingerMs` without agent activity the leftovers are stopped (also stdio MCP servers of the
   * session). That may start another turn of the agent: every `activity()` restarts the wait. Only when the CLI
   * then stays silent for LINGER_STOP_FACTOR x `lingerMs` and `hasResult()` is true is the CLI stopped too.
   */
  answered: (hasResult: () => boolean) => void;
  /** Call on signs of agent work that may follow an answer (not on progress reports of background commands). */
  activity: () => void;
  /** Call when the agent went on working after `answered` (e.g. its answer was rejected). */
  working: () => void;
}

/** How long a CLI may stay alive after its final answer before its leftover background processes are stopped. */
export const CLI_LINGER_MS = 60_000;
/** A CLI silent for this many linger periods after its leftovers were stopped is stopped itself (its result is used). */
const LINGER_STOP_FACTOR = 5;

/**
 * Spawns an AI CLI. These CLIs need their own (subscription) credentials, so
 * they are NOT wrapped in the studio project sandbox; instead each provider
 * enables the CLI's own OS sandbox for the tools the model runs.
 */
export function spawnCli(opts: {
  file: string;
  args: string[];
  cwd: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onStdout?: (t: string) => void;
  onStderr?: (t: string) => void;
  lingerMs?: number;
  onLeftoversStopped?: (count: number) => void;
}): SpawnedCli {
  // Tag the agent's process tree so background processes it leaves behind are reaped.
  const tag = newProcTag();
  const child = spawn(opts.file, opts.args, {
    cwd: opts.cwd,
    env: { ...(opts.env ?? process.env), [PROC_TAG_VAR]: tag },
    detached: platform() !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: platform() === "win32",
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let cancelled = false;
  child.stdout?.on("data", (c: Buffer) => {
    const t = c.toString("utf8");
    stdout = (stdout + t).slice(-2_000_000);
    opts.onStdout?.(t);
  });
  child.stderr?.on("data", (c: Buffer) => {
    const t = c.toString("utf8");
    stderr = (stderr + t).slice(-200_000);
    opts.onStderr?.(t);
  });
  // A CLI that exits before reading its prompt must not crash the worker (EPIPE).
  child.stdin?.on("error", () => {});
  if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
  else child.stdin?.end();

  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child, "SIGTERM");
    setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
  }, opts.timeoutMs);
  const onAbort = () => {
    cancelled = true;
    killTree(child, "SIGTERM");
    setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const lingerMs = opts.lingerMs ?? CLI_LINGER_MS;
  let finished = false;
  let endedAfterResult = false;
  let linger: NodeJS.Timeout | null = null;
  let answer: (() => boolean) | null = null; // set while waiting for the CLI to exit after an answer
  let round = 0; // invalidates a pending stop when the agent goes on working or the CLI exits
  const working = () => {
    round++;
    if (linger) clearTimeout(linger);
    linger = null;
    answer = null;
  };
  // "close" can come long after "exit" (a leftover holds stdout): never signal by the PID of an exited CLI.
  const alive = () => child.exitCode === null && child.signalCode === null;
  const answered = (hasResult: () => boolean) => {
    working();
    if (finished || !child.pid) return;
    answer = hasResult;
    const mine = round;
    const current = () => mine === round && !finished;
    linger = setTimeout(() => {
      if (!alive()) return void reapTagged(tag);
      void reapChildren(child.pid!, tag, () => current() && alive()).then((n) => {
        if (!current()) return;
        if (n) opts.onLeftoversStopped?.(n);
        linger = setTimeout(() => {
          if (!current() || !alive() || !hasResult()) return;
          endedAfterResult = true;
          killTree(child, "SIGTERM");
          setTimeout(() => {
            if (alive()) killTree(child, "SIGKILL");
          }, 5000).unref();
        }, lingerMs * LINGER_STOP_FACTOR);
      });
    }, lingerMs);
  };

  const done = new Promise<CliOutcome>((resolve) => {
    const fin = (code: number | null, extra = "") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      working();
      void reapTagged(tag);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut, cancelled, endedAfterResult });
    };
    child.on("error", (e) => fin(127, `\n${e.message}`));
    child.on("close", (code) => fin(code));
  });
  const activity = () => {
    if (answer) answered(answer);
  };
  return { child, done, answered, activity, working };
}
