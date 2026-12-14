import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

/**
 * OS-level isolation for commands executed by the studio on behalf of agents
 * (dependency installs, builds, tests, previews). Git worktrees alone are not
 * a security boundary, so every project command runs through this layer.
 *
 * - macOS: Seatbelt profile via /usr/bin/sandbox-exec (write access limited to
 *   the workspace + caches + temp, reads of credential stores and personal
 *   folders denied, optional network denial).
 * - Linux: bubblewrap (bwrap) when installed.
 * - Windows / no tool available: runs unsandboxed but with a scrubbed
 *   environment; the outcome is recorded as `sandboxed: false` so the
 *   dashboard and audit log show the weaker isolation honestly.
 */

export interface SandboxPolicy {
  /** Directories the command may write to (workspace, worktree). */
  writablePaths: string[];
  /** Additional readable paths that would otherwise be denied. */
  readablePaths?: string[];
  /** Extra writable directories for tool caches (e.g. Unity, Gradle). */
  extraWritable?: string[];
  allowNetwork: boolean;
}

export interface SandboxSupport {
  kind: "seatbelt" | "bwrap" | "none";
  available: boolean;
  detail: string;
}

let cachedSupport: SandboxSupport | null = null;

export function sandboxSupport(): SandboxSupport {
  if (cachedSupport) return cachedSupport;
  const os = platform();
  if (process.env.STUDIO_DISABLE_SANDBOX === "1") {
    cachedSupport = { kind: "none", available: false, detail: "disabled by STUDIO_DISABLE_SANDBOX=1" };
  } else if (os === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    cachedSupport = { kind: "seatbelt", available: true, detail: "macOS Seatbelt (sandbox-exec)" };
  } else if (os === "linux") {
    const r = spawnSync("bwrap", ["--version"], { encoding: "utf8" });
    cachedSupport =
      r.status === 0
        ? { kind: "bwrap", available: true, detail: `bubblewrap ${r.stdout.trim()}` }
        : { kind: "none", available: false, detail: "bubblewrap (bwrap) not installed - install it for command isolation" };
  } else {
    cachedSupport = { kind: "none", available: false, detail: `no supported sandbox on ${os}; commands run with scrubbed environment only` };
  }
  return cachedSupport;
}

/**
 * Extra roots hidden from agents and project commands: the projects root and the
 * folders of other projects (set by the worker from its config and each lease).
 * A task's own workspace and git directory are re-allowed by the keep/readable
 * paths, so adding roots only ever narrows access. The set only grows.
 */
const protectedRoots = new Set<string>();
export function addProtectedRoots(paths: Array<string | null | undefined>): void {
  const h = fold(real(homedir()));
  for (const p of paths) {
    if (!p || !p.startsWith("/")) continue;
    const r = resolve(p);
    const f = fold(real(r));
    // Never the home directory or its ancestors (any spelling): toolchains (~/.nvm, ~/.cache ...) live there.
    if (f === "/" || h === f || h.startsWith(f.endsWith("/") ? f : f + "/")) continue;
    protectedRoots.add(r);
  }
}

/** Paths that must never be readable by project commands or agents. */
export function sensitivePaths(): string[] {
  const h = homedir();
  const studioHome = process.env.STUDIO_HOME ? process.env.STUDIO_HOME.replace(/^~(?=\/)/, h) : join(h, ".aicrew");
  return [
    join(h, ".ssh"),
    join(h, ".aws"),
    join(h, ".gnupg"),
    join(h, ".kube"),
    join(h, ".docker"),
    join(h, ".netrc"),
    join(h, ".npmrc"),
    join(h, ".pypirc"),
    join(h, ".git-credentials"),
    join(h, ".gradle", "gradle.properties"),
    join(h, ".m2", "settings.xml"),
    join(h, ".cargo", "credentials"),
    join(h, ".cargo", "credentials.toml"),
    join(h, ".pgpass"),
    join(h, ".vault-token"),
    join(h, ".config", "op"),
    join(h, ".config", "hub"),
    join(h, ".config", "doctl"),
    join(h, ".config", "netlify"),
    join(h, ".config", "vercel"),
    join(h, ".config", "firebase"),
    join(h, ".config", "configstore"),
    join(h, ".terraform.d"),
    join(h, ".zsh_history"),
    join(h, ".bash_history"),
    join(h, ".config", "gh"),
    join(h, ".config", "gcloud"),
    join(h, ".azure"),
    join(h, ".codex"),
    join(h, ".claude"),
    join(h, ".claude.json"),
    join(h, ".local", "share", "opencode"),
    join(h, "Library", "Keychains"),
    join(h, "Library", "Cookies"),
    join(h, "Library", "Mail"),
    join(h, "Library", "Messages"),
    join(h, "Library", "Safari"),
    join(h, "Library", "Application Support", "Google", "Chrome"),
    join(h, "Library", "Application Support", "Firefox"),
    join(h, "Documents"),
    join(h, "Desktop"),
    join(h, "Downloads"),
    join(h, "Pictures"),
    join(h, "Movies"),
    join(h, "Music"),
    studioHome,
    ...protectedRoots,
  ];
}

const PERSONAL_FOLDERS = ["Documents", "Desktop", "Downloads", "Pictures", "Movies", "Music"];

/**
 * Why a path must not be granted as an extra readable path (null = fine).
 * Never a path that contains a protected location (/, home, ~/Desktop, the
 * projects root...), never anything inside credential stores or the studio home.
 * Subfolders of personal folders and of protected roots are allowed (e.g. an MCP
 * server installed in ~/Desktop/tools/x).
 */
export function readableGrantProblem(raw: string): string | null {
  if (!raw.startsWith("/")) return `${raw}: must be an absolute path`;
  const p = fold(real(raw));
  const h = homedir();
  const soft = new Set([...PERSONAL_FOLDERS.map((f) => fold(real(join(h, f)))), ...[...protectedRoots].map((r) => fold(real(r)))]);
  const inside = (a: string, b: string) => a === b || a.startsWith(b.endsWith("/") ? b : b + "/");
  for (const sp of sensitivePaths().map((x) => fold(real(x)))) {
    if (inside(sp, p)) return `${raw}: would expose the protected location ${sp}`;
    if (!soft.has(sp) && inside(p, sp)) return `${raw}: lies inside the protected location ${sp}`;
  }
  return null;
}

function cacheDirs(): string[] {
  const h = homedir();
  return [
    join(h, ".npm"),
    join(h, ".cache"),
    join(h, "Library", "Caches"),
    join(h, "Library", "pnpm"),
    join(h, ".local", "share", "pnpm"),
    join(h, ".pnpm-store"),
    join(h, ".yarn"),
    join(h, ".bun"),
    join(h, ".nuget"),
    join(h, ".dotnet"),
    join(h, ".gradle"),
    join(h, ".cargo", "registry"),
    join(h, "Library", "Unity"),
    join(h, "Library", "Logs"),
    join(h, ".expo"),
  ];
}

/**
 * Canonical path as the OS sees it: native realpath (real letter case on macOS),
 * and for paths that do not exist yet the deepest existing ancestor + the rest.
 */
function real(p: string): string {
  const abs = resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return abs;
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** macOS (APFS default) and Windows match paths case-insensitively - so must our checks. */
const CASE_INSENSITIVE = platform() === "darwin" || platform() === "win32";
const fold = (p: string) => (CASE_INSENSITIVE ? p.normalize("NFD").toLowerCase() : p.normalize("NFD"));

const sbplString = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Roslyn's shared compiler server (VBCSCompiler; used by Unity/Bee and `dotnet build`) listens on
 * /tmp/<43-character base64url hash of user + compiler directory>: one socket per user, shared by
 * every Unity editor and build. A sandboxed command must neither use another process's server (an
 * unsandboxed user editor, or another run's server confined to another worktree: CS2011 "error
 * opening response file") nor replace that socket with its own sandbox-confined server (breaking the
 * user's editor). Denying exactly these paths makes the compiler fall back to in-process compilation
 * (verified on macOS with Unity 6000.3's Roslyn). SBPL regexes have no {n}: the class is repeated.
 */
export const COMPILER_SERVER_SOCKET_REGEX = `^/private/tmp/${"[-_A-Za-z0-9]".repeat(43)}$`;

export function seatbeltProfile(policy: SandboxPolicy): string {
  const writable = [
    ...policy.writablePaths,
    ...(policy.extraWritable ?? []),
    ...cacheDirs(),
    tmpdir(),
    "/private/tmp",
    "/private/var/folders",
    "/tmp",
  ].map(real);
  const readable = [...policy.writablePaths, ...(policy.readablePaths ?? [])].map(real);
  const deniedReads = sensitivePaths().map(real);
  const lines = [
    "(version 1)",
    "(allow default)",
    // Writes: deny everything, then re-allow the workspace, caches and temp dirs.
    "(deny file-write* (subpath \"/\"))",
    `(allow file-write* ${writable.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/") (regex #"^/dev/ttys"))',
    // Reads: credential stores and personal folders are denied ...
    `(deny file-read* ${deniedReads.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`,
    // ... except the workspace itself (which may live inside e.g. ~/Desktop).
    `(allow file-read* ${readable.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`,
    // Directory listing of ancestors is needed by many tools (realpath, cwd lookups).
    "(allow file-read-metadata)",
  ];
  if (!policy.allowNetwork) {
    lines.push("(deny network*)");
    // Only loopback: outbound to localhost and local servers bound to localhost.
    // (A `(local ip "localhost:*")` filter on network* would match every outbound
    // socket and silently re-open the internet: verified on macOS 26.)
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
    lines.push('(allow network-bind network-inbound (local ip "localhost:*"))');
    lines.push('(allow network* (remote unix-socket))');
  }
  // Last, so no allow rule above re-opens them: never use or take over the per-user shared C#
  // compiler server (see COMPILER_SERVER_SOCKET_REGEX).
  lines.push(`(deny network-outbound (remote unix-socket (path-regex #"${COMPILER_SERVER_SOCKET_REGEX}")))`);
  lines.push(`(deny file-write* (regex #"${COMPILER_SERVER_SOCKET_REGEX}"))`);
  return lines.join("\n");
}

export function bwrapArgs(policy: SandboxPolicy): string[] {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--die-with-parent"];
  // Directories are hidden by an empty tmpfs; single files (e.g. ~/.netrc) by /dev/null.
  for (const p of sensitivePaths()) {
    if (!existsSync(p)) continue;
    if (statSync(p).isDirectory()) args.push("--tmpfs", p);
    else args.push("--ro-bind", "/dev/null", p);
  }
  // Later mounts win: re-expose read-only inputs and the writable workspace even
  // when they live under a hidden folder (e.g. ~/Desktop or the studio home).
  for (const p of (policy.readablePaths ?? []).filter(existsSync)) args.push("--ro-bind", p, p);
  for (const p of [...cacheDirs(), ...policy.writablePaths, ...(policy.extraWritable ?? [])].filter(existsSync)) args.push("--bind", p, p);
  if (!policy.allowNetwork) args.push("--unshare-net");
  return args;
}

/**
 * Wraps a command (file + args) in the platform sandbox. Returns the command
 * unchanged with sandboxed=false when no sandbox is available.
 */
export function wrapCommand(file: string, args: string[], policy: SandboxPolicy): { file: string; args: string[]; sandboxed: boolean } {
  const support = sandboxSupport();
  if (!support.available) return { file, args, sandboxed: false };
  if (support.kind === "seatbelt") {
    return { file: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(policy), file, ...args], sandboxed: true };
  }
  if (support.kind === "bwrap") {
    return { file: "bwrap", args: [...bwrapArgs(policy), "--", file, ...args], sandboxed: true };
  }
  return { file, args, sandboxed: false };
}

/**
 * Read-deny list for sandboxes that cannot re-allow a path below a denied one
 * (Claude Code's `sandbox.filesystem.denyRead`). Sensitive folders are denied
 * whole unless they contain a path that must stay readable (the workspace, its
 * git directory); then every sibling along the way down is denied instead.
 */
export function denyReadPaths(keep: string[], extra: string[] = []): string[] {
  const keepAbs = keep.filter(Boolean).map(real);
  const out = new Set<string>();
  const sep = "/";
  const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  const walk = (dir: string, depth: number) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    // No caps: a skipped sibling would silently stay readable. The walk only
    // descends along the ancestry of keep paths, so it is bounded by path depth.
    for (const name of entries) {
      const child = join(dir, name);
      const holds = keepAbs.filter((k) => inside(child, k));
      if (holds.length === 0) out.add(child);
      else if (!keepAbs.includes(child)) walk(child, depth + 1);
    }
  };
  for (const raw of [...sensitivePaths(), ...extra]) {
    if (!raw || !existsSync(raw)) continue;
    const p = real(raw);
    if (keepAbs.some((k) => inside(p, k))) walk(p, 0);
    else out.add(p);
  }
  // Fail closed rather than pass a truncated list: the settings travel on the
  // command line, so an enormous list means the workspace must move elsewhere.
  if (out.size > MAX_DENY_ENTRIES) {
    throw new Error(
      `the workspace lies inside a protected folder with ${out.size} other entries; move the studio workspaces (STUDIO_WORKSPACES_DIR) to a dedicated directory`,
    );
  }
  return [...out];
}

const MAX_DENY_ENTRIES = 5000;

/** The workspace plus the git directories a linked worktree needs (`git status` inside the agent). */
export function workspaceKeepPaths(cwd: string): string[] {
  const keep = [cwd];
  try {
    const link = join(cwd, ".git");
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(link, "utf8"));
    if (m) {
      const gitdir = resolve(cwd, m[1].trim());
      keep.push(gitdir);
      const common = join(gitdir, "commondir");
      if (existsSync(common)) keep.push(resolve(gitdir, readFileSync(common, "utf8").trim()));
    }
  } catch {
    /* plain repository or no git */
  }
  return keep;
}
