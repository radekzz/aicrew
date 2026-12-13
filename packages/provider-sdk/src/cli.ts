import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { platform } from "node:os";
import { killTree, newProcTag, PROC_TAG_VAR, reapTagged } from "@aicrew/security";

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

export interface SpawnedCli {
  child: ChildProcess;
  done: Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean }>;
}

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

  const done = new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean }>((resolve) => {
    let finished = false;
    const fin = (code: number | null, extra = "") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      void reapTagged(tag);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: stderr + extra, timedOut, cancelled });
    };
    child.on("error", (e) => fin(127, `\n${e.message}`));
    child.on("close", (code) => fin(code));
  });
  return { child, done };
}
