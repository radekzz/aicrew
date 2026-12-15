import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { redact } from "@aicrew/shared";
import type { CommandOutcome } from "@aicrew/shared";
import { wrapCommand, type SandboxPolicy } from "./sandbox.ts";
import { checkCommandPolicy } from "./policy.ts";

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "windir",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "DOTNET_ROOT",
  "GOPATH",
  "GOROOT",
  "PYENV_ROOT",
  "NVM_DIR",
  "VOLTA_HOME",
  "COREPACK_HOME",
  "PNPM_HOME",
  "DEVELOPER_DIR",
  "PLAYWRIGHT_BROWSERS_PATH",
  "UNITY_PATH",
  "UE_ROOT",
  "BLENDER_PATH",
  "OLLAMA_HOST",
];

/**
 * Builds a minimal environment for untrusted project commands: only an
 * allow-list of non-secret variables is forwarded, never tokens or keys.
 */
export function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of SAFE_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.CI = "1";
  env.FORCE_COLOR = "0";
  env.NO_COLOR = "1";
  env.HOME = env.HOME ?? homedir();
  env.TMPDIR = env.TMPDIR ?? tmpdir();
  env.NODE_OPTIONS = "";
  return { ...env, ...extra };
}

/**
 * Environment for AI agent CLIs: the scrubbed allow-list plus what the CLIs
 * need to find their own subscription login and reach their service through
 * a corporate proxy. Tokens, API keys and cloud credentials are never passed.
 */
export function agentEnv(extraKeys: string[] = [], extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = scrubbedEnv();
  delete env.CI; // interactive CLIs behave differently under CI; they run non-interactively anyway
  delete env.NODE_OPTIONS;
  const keys = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", ...extraKeys];
  for (const k of keys) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...extra };
}

export interface RunOptions {
  /** Shell command line (executed via /bin/sh -c or cmd /c). */
  command?: string;
  /** Or an explicit executable + args (no shell). */
  file?: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Inherit the full parent environment (only for trusted studio commands such as git). */
  trustedEnv?: boolean;
  timeoutMs?: number;
  /** Sandbox policy. Omit for trusted studio-internal commands (git plumbing). */
  sandbox?: SandboxPolicy;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  signal?: AbortSignal;
  maxOutputChars?: number;
  input?: string;
  audit?: (entry: { command: string; cwd: string; sandboxed: boolean; exitCode: number | null; durationMs: number; blocked?: string }) => void;
  /** Detach into its own process group (default true on POSIX). */
  detached?: boolean;
}

// ---------------------------------------------------------------------------
// Orphan reaping. Agents and project scripts often start background servers
// (`nohup node server.js &`); those get re-parented to init with their own
// process group, so killing the spawned process group misses them. Every
// untrusted process tree therefore carries a tag in its environment, and all
// processes still carrying the tag are terminated when the execution ends.
// ---------------------------------------------------------------------------

export const PROC_TAG_VAR = "AICREW_PROC_TAG";
export const newProcTag = (): string => randomBytes(8).toString("hex");

function taggedPids(tag: string): Promise<number[]> {
  const needle = `${PROC_TAG_VAR}=${tag}`;
  if (platform() === "linux") {
    const pids: number[] = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
      try {
        if (readFileSync(`/proc/${d}/environ`, "utf8").split("\0").includes(needle)) pids.push(Number(d));
      } catch {
        /* gone or not ours */
      }
    }
    return Promise.resolve(pids);
  }
  if (platform() !== "darwin") return Promise.resolve([]);
  return new Promise((resolve) => {
    // `ps -E` appends each process's environment (own processes only).
    const ps = spawn("ps", ["-Eww", "-ax", "-o", "pid=", "-o", "command="], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    ps.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    ps.on("error", () => resolve([]));
    ps.on("close", () => {
      const pids: number[] = [];
      for (const line of out.split("\n")) {
        if (!line.includes(needle)) continue;
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (pid && pid !== process.pid) pids.push(pid);
      }
      resolve(pids);
    });
  });
}

/** Terminates every process that still carries `tag` (SIGTERM, then SIGKILL). Returns how many were found. */
export async function reapTagged(tag: string, graceMs = 2000): Promise<number> {
  const pids = await taggedPids(tag);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  if (pids.length) {
    setTimeout(() => {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* exited */
        }
      }
    }, graceMs).unref();
  }
  return pids.length;
}

/** PIDs of all live descendants of `root` (by parent PID; empty on Windows or when `ps` fails). */
function descendantPids(root: number): Promise<number[]> {
  if (platform() === "win32") return Promise.resolve([]);
  return new Promise((resolve) => {
    const ps = spawn("ps", ["-A", "-o", "pid=,ppid="], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    ps.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    ps.on("error", () => resolve([]));
    ps.on("close", () => {
      const children = new Map<number, number[]>();
      for (const line of out.split("\n")) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (pid && ppid && pid !== ps.pid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      const found: number[] = [];
      const queue = [root];
      while (queue.length) {
        for (const pid of children.get(queue.shift()!) ?? []) {
          if (found.includes(pid)) continue;
          found.push(pid);
          queue.push(pid);
        }
      }
      resolve(found);
    });
  });
}

/**
 * Terminates everything `root` started (descendants and processes carrying `tag`) but not `root` itself
 * (SIGTERM, then SIGKILL). `stillWanted` is asked after the process listing and before any signal.
 * Returns how many were found.
 */
export async function reapChildren(root: number, tag: string, stillWanted: () => boolean = () => true, graceMs = 2000): Promise<number> {
  const pids = [...new Set([...(await descendantPids(root)), ...(await taggedPids(tag))])].filter((p) => p !== root && p !== process.pid);
  if (!stillWanted()) return 0;
  const signal = (sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal("SIGTERM");
  if (pids.length) setTimeout(() => signal("SIGKILL"), graceMs).unref();
  return pids.length;
}

export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!child.pid) return;
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

/** Runs a command, capturing (redacted) output, with timeout, cancellation and sandboxing. */
export function runCommand(opts: RunOptions): Promise<CommandOutcome> {
  const started = Date.now();
  const display = opts.command ?? [opts.file, ...(opts.args ?? [])].join(" ");
  const maxChars = opts.maxOutputChars ?? 200_000;

  const violation = opts.sandbox ? checkCommandPolicy(display) : null;
  if (violation) {
    const outcome: CommandOutcome = {
      command: display,
      cwd: opts.cwd,
      exitCode: 126,
      durationMs: 0,
      output: `Blocked by studio security policy: ${violation}`,
      timedOut: false,
      sandboxed: true,
    };
    opts.audit?.({ command: display, cwd: opts.cwd, sandboxed: true, exitCode: 126, durationMs: 0, blocked: violation });
    return Promise.resolve(outcome);
  }

  let file: string;
  let args: string[];
  if (opts.command !== undefined) {
    if (platform() === "win32") {
      file = process.env.ComSpec ?? "cmd.exe";
      args = ["/d", "/s", "/c", opts.command];
    } else {
      file = "/bin/sh";
      args = ["-c", opts.command];
    }
  } else {
    file = opts.file!;
    args = opts.args ?? [];
  }

  let sandboxed = false;
  if (opts.sandbox) {
    const w = wrapCommand(file, args, opts.sandbox);
    file = w.file;
    args = w.args;
    sandboxed = w.sandboxed;
  }

  const env = opts.trustedEnv ? { ...process.env, ...opts.env } : scrubbedEnv(opts.env);
  const tag = opts.trustedEnv ? null : newProcTag();
  if (tag) env[PROC_TAG_VAR] = tag;

  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let settled = false;
    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = redact(chunk.toString("utf8"));
      opts.onOutput?.(stream, text);
      output += text;
      if (output.length > maxChars * 1.5) output = output.slice(-maxChars);
    };

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd,
        env,
        detached: opts.detached ?? platform() !== "win32",
        stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ command: display, cwd: opts.cwd, exitCode: 127, durationMs: 0, output: String(e), timedOut: false, sandboxed });
      return;
    }
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => {}); // EPIPE when the command exits early
      child.stdin?.end(opts.input);
    }
    child.stdout?.on("data", (c: Buffer) => append("stdout", c));
    child.stderr?.on("data", (c: Buffer) => append("stderr", c));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child, "SIGTERM");
          setTimeout(() => killTree(child, "SIGKILL"), 5000).unref();
        }, opts.timeoutMs)
      : null;
    const onAbort = () => {
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 3000).unref();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      if (tag) void reapTagged(tag); // background leftovers (servers, watchers)
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) output += `\n${err.message}`;
      const durationMs = Date.now() - started;
      const exitCode = err && code === null ? 127 : code;
      opts.audit?.({ command: display, cwd: opts.cwd, sandboxed, exitCode, durationMs });
      resolve({
        command: display,
        cwd: opts.cwd,
        exitCode,
        durationMs,
        output: output.length > maxChars ? output.slice(-maxChars) : output,
        timedOut,
        sandboxed,
      });
    };
    child.on("error", (e) => finish(null, e));
    child.on("close", (code, sig) => finish(code ?? (sig ? 128 : null)));
  });
}

/** Starts a long-running process (preview servers). Returns a handle to stop it. */
export function startProcess(opts: Omit<RunOptions, "timeoutMs">): { child: ChildProcess; stop: () => void; output: () => string; sandboxed: boolean } {
  const procTag = newProcTag();
  let file: string;
  let args: string[];
  if (opts.command !== undefined) {
    file = platform() === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh";
    args = platform() === "win32" ? ["/d", "/s", "/c", opts.command] : ["-c", opts.command];
  } else {
    file = opts.file!;
    args = opts.args ?? [];
  }
  let sandboxed = false;
  if (opts.sandbox) {
    const w = wrapCommand(file, args, opts.sandbox);
    file = w.file;
    args = w.args;
    sandboxed = w.sandboxed;
  }
  let out = "";
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: { ...(opts.trustedEnv ? { ...process.env, ...opts.env } : scrubbedEnv(opts.env)), [PROC_TAG_VAR]: procTag },
    detached: platform() !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const onData = (stream: "stdout" | "stderr") => (c: Buffer) => {
    const t = redact(c.toString("utf8"));
    out = (out + t).slice(-100_000);
    opts.onOutput?.(stream, t);
  };
  child.stdout?.on("data", onData("stdout"));
  child.stderr?.on("data", onData("stderr"));
  child.on("error", (e) => {
    out += `\n${e.message}`;
  });
  return {
    child,
    sandboxed,
    output: () => out,
    stop: () => {
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 3000).unref();
      void reapTagged(procTag);
    },
  };
}
