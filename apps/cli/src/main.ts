#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statfsSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { ensureConfigFile, findRepoRoot, inputAttachmentNameProblem, isImageAttachmentName, loadConfig, sanitizeAttachmentName, studioHome, type StudioConfig } from "@aicrew/shared";
import { Store } from "@aicrew/persistence";
import { sandboxSupport } from "@aicrew/security";
import { createProviderRegistry } from "@aicrew/providers";

const repoRoot = findRepoRoot(import.meta.dirname);
// Optional `.env` in the repository root (see .env.example); real environment variables win.
const envFile = join(repoRoot, ".env");
if (existsSync(envFile)) {
  const before = { ...process.env };
  process.loadEnvFile(envFile);
  Object.assign(process.env, before);
}
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"];
const c = {
  ok: (s: string) => `\x1b[32m✔\x1b[0m ${s}`,
  warn: (s: string) => `\x1b[33m!\x1b[0m ${s}`,
  err: (s: string) => `\x1b[31m✖\x1b[0m ${s}`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once("error", () => res(false));
    s.listen(port, host, () => s.close(() => res(true)));
  });
}

function version(cmd: string, args = ["--version"]): string | null {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split("\n")[0] : null;
}

function playwrightCli(): string | null {
  const p = join(repoRoot, "packages", "agent-runtime", "node_modules", "playwright-core", "cli.js");
  return existsSync(p) ? p : null;
}

async function doctor(cfg: StudioConfig | null): Promise<number> {
  let problems = 0;
  console.log(c.bold("\nAICrew Studio diagnostics\n"));
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj > 22 || (maj === 22 && min >= 13)) console.log(c.ok(`Node.js ${process.versions.node}`));
  else (problems++, console.log(c.err(`Node.js ${process.versions.node} - need >= 22.13 (built-in sqlite + type stripping)`)));
  const gitV = version("git");
  gitV ? console.log(c.ok(gitV)) : (problems++, console.log(c.err("git not found")));
  const sb = sandboxSupport();
  sb.available ? console.log(c.ok(`command sandbox: ${sb.detail}`)) : console.log(c.warn(`command sandbox unavailable: ${sb.detail}`));
  if (!cfg) {
    console.log(c.err("not configured - run `pnpm run setup`"));
    return problems + 1;
  }
  console.log(c.ok(`config: ${join(cfg.home, "config.json")}`));
  try {
    const s = new Store(cfg.dbPath);
    s.close();
    console.log(c.ok(`database: ${cfg.dbPath} (migrations applied)`));
  } catch (e) {
    problems++;
    console.log(c.err(`database: ${(e as Error).message}`));
  }
  try {
    const st = statfsSync(existsSync(cfg.workspacesDir) ? cfg.workspacesDir : cfg.home);
    const gb = (st.bavail * st.bsize) / 1024 ** 3;
    if (gb < 5) problems++;
    console.log((gb < 5 ? c.warn : c.ok)(`disk free for workspaces: ${gb.toFixed(1)} GB`));
  } catch {
    /* ignore */
  }
  console.log(c.bold("\nAI providers (subscription CLIs; paid APIs disabled)"));
  const reg = await createProviderRegistry({ ollamaHost: cfg.ollama.host, plugins: cfg.plugins });
  let anyProvider = false;
  for (const p of reg.list()) {
    const a = await p.checkAvailability();
    anyProvider ||= a.available;
    const line = `${p.name}: ${a.available ? "available" : "unavailable"}${a.version ? ` (${a.version})` : ""}${a.reason ? c.dim(` - ${a.reason}`) : ""}`;
    console.log(a.available ? c.ok(line) : c.warn(line));
  }
  if (!anyProvider) (problems++, console.log(c.err("No AI provider is available. Install and sign in to Claude Code or Codex.")));
  console.log(c.bold("\nWorker capabilities"));
  const { detectCapabilities } = await import("@aicrew/worker");
  const caps = await detectCapabilities();
  console.log(c.ok(caps.join(", ")));
  if (!caps.includes("playwright")) console.log(c.warn("Playwright Chromium missing: visual verification will be 'blocked'. Run `pnpm run setup`."));
  console.log(c.bold("\nControl plane"));
  console.log(c.ok(`bind ${cfg.host}:${cfg.port}${cfg.tls ? " (TLS)" : ""}; worker → ${cfg.serverUrl}; worker id ${cfg.workerId}; max concurrent agents ${cfg.maxConcurrentAgents} (+${cfg.lightSlots} light)`));
  if (!(await portFree(cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host, cfg.port))) console.log(c.warn(`port ${cfg.port} is in use (studio already running?)`));
  if (!existsSync(join(repoRoot, "apps", "dashboard", "dist", "index.html"))) console.log(c.warn("dashboard not built yet (`pnpm build`); `pnpm studio:start` builds it automatically"));
  console.log(problems ? c.warn(`\n${problems} problem(s) found\n`) : c.ok("\nAll checks passed\n"));
  return problems;
}

async function setup(): Promise<void> {
  const r = ensureConfigFile();
  console.log(r.created ? c.ok(`created ${r.path} with fresh tokens (mode 600)`) : c.ok(`config exists: ${r.path}`));
  const cfg = loadConfig({ repoRoot });
  new Store(cfg.dbPath).close();
  console.log(c.ok(`database initialised at ${cfg.dbPath}`));
  const pw = playwrightCli();
  if (pw) {
    console.log(c.dim("installing headless Chromium for visual verification (one-time, ~100 MB)..."));
    const res = spawnSync(process.execPath, [pw, "install", "chromium-headless-shell"], { stdio: "inherit" });
    console.log(res.status === 0 ? c.ok("Playwright Chromium ready") : c.warn("Playwright browser install failed; visual checks will report 'blocked'"));
  }
  await buildDashboard();
  await doctor(cfg);
  console.log(`Start the studio:  ${c.bold("pnpm studio:start")}\n`);
}

/** Newest modification time of the dashboard sources (src/, index.html, configs). */
function dashboardSourceMtime(): number {
  const root = join(repoRoot, "apps", "dashboard");
  let newest = 0;
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  try {
    walk(join(root, "src"));
    for (const f of ["index.html", "package.json", "vite.config.ts"]) if (existsSync(join(root, f))) newest = Math.max(newest, statSync(join(root, f)).mtimeMs);
  } catch {
    /* sources missing (packaged install): keep the existing build */
  }
  return newest;
}

async function buildDashboard(force = false): Promise<void> {
  const built = join(repoRoot, "apps", "dashboard", "dist", "index.html");
  if (!force && existsSync(built) && statSync(built).mtimeMs >= dashboardSourceMtime()) return;
  console.log(c.dim("building dashboard..."));
  const r = spawnSync("corepack", ["pnpm", "--filter", "@aicrew/dashboard", "build"], { cwd: repoRoot, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) console.log(c.warn("dashboard build failed; API remains available"));
}

/** Opens the dashboard in the default browser (standalone mode); STUDIO_NO_OPEN=1 or --no-open disables it. */
function openBrowser(url: string): void {
  if (process.env.STUDIO_NO_OPEN === "1" || process.argv.includes("--no-open") || process.env.CI) return;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    /* no browser available: the URL is printed above */
  }
}

async function runServer(withWorker: boolean): Promise<void> {
  const cfg = loadConfig({ repoRoot });
  const displayHost = cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
  const base = `${cfg.tls ? "https" : "http"}://${displayHost}:${cfg.port}`;
  const dashboardUrl = `${base}/#token=${cfg.adminToken}`;
  // Already running? Do not fail on the busy port - just bring the dashboard up.
  // Only hand the token to the browser when the port really serves this studio.
  const alive = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) })
    .then(async (r) => r.ok && ((await r.json()) as { service?: string }).service === "aicrew-studio")
    .catch(() => false);
  if (alive) {
    console.log(c.ok(`AICrew Studio is already running on ${base}`));
    console.log(`Dashboard: ${dashboardUrl}`);
    if (withWorker) openBrowser(dashboardUrl);
    return;
  }
  const { startControlPlane } = await import("@aicrew/control-plane");
  if (withWorker) await buildDashboard();
  const cp = await startControlPlane(cfg, { localWorker: withWorker });
  console.log(c.bold(`\nAICrew Studio control plane on ${base}`));
  console.log(`Dashboard: ${dashboardUrl}`);
  console.log(c.dim("(the token is kept in the URL fragment, never sent in requests' URLs or logs)"));
  if (withWorker || cfg.projectsDirExplicit) console.log(c.dim(`New projects are created in ${cfg.projectsDir}/<project-name> (change it in System → Studio settings). Stop with Ctrl+C.\n`));
  if (withWorker) openBrowser(dashboardUrl);
  let worker: ChildProcess | null = null;
  let stopping = false;
  const startWorker = () => {
    worker = spawn(process.execPath, [...NODE_FLAGS, join(repoRoot, "apps", "cli", "src", "main.ts"), "worker"], { stdio: "inherit", env: { ...process.env, STUDIO_SERVER_URL: `http://127.0.0.1:${cfg.port}` } });
    worker.on("exit", (code) => {
      if (stopping) return;
      console.log(c.warn(`local worker exited (${code}); restarting in 3s`));
      setTimeout(startWorker, 3000);
    });
  };
  if (withWorker) startWorker();
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("\nshutting down...");
    if (worker) {
      worker.kill("SIGINT");
      await new Promise((r) => worker!.once("exit", r).once("error", r));
    }
    await cp.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function runWorker(): Promise<void> {
  const cfg = loadConfig({ repoRoot });
  const { WorkerRuntime } = await import("@aicrew/worker");
  const w = new WorkerRuntime(cfg);
  // A stray rejection must not take down running agent sessions; a real crash
  // kills child process trees first so no orphan keeps editing a worktree.
  process.on("unhandledRejection", (e) => console.error("[worker] unhandled rejection:", e));
  process.on("uncaughtException", (e) => {
    console.error("[worker] fatal:", e);
    w.emergencyStop();
    setTimeout(() => process.exit(1), 1000).unref();
  });
  await w.start();
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await w.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function api(path: string, body?: unknown): Promise<unknown> {
  const cfg = loadConfig({ repoRoot });
  const r = await fetch(`${cfg.serverUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function project(): Promise<void> {
  const sub = process.argv[3];
  if (sub === "create") {
    const assignment = arg("assignment") ?? (arg("file") ? readFileSync(arg("file")!, "utf8") : undefined);
    if (!assignment) throw new Error("--assignment or --file required");
    // A relative --path is relative to the current folder (the server accepts absolute or ~/ paths only).
    const localPath = arg("path");
    const p = (await api("/api/projects", {
      name: arg("name") ?? assignment.slice(0, 60),
      assignment,
      localPath: localPath && !localPath.startsWith("~") ? resolve(localPath) : localPath,
      directory: arg("dir"),
      repositoryUrl: arg("repo"),
      workflow: arg("workflow"),
      settings: arg("settings") ? JSON.parse(arg("settings")!) : {},
    })) as { id: string; status: string };
    console.log(c.ok(`project ${p.id} created (${p.status})`));
  } else if (sub === "list") {
    const ps = (await api("/api/projects")) as Array<{ id: string; name: string; status: string; phase: string; progress: number }>;
    for (const p of ps) console.log(`${p.id}  ${p.status.padEnd(10)} ${p.phase.padEnd(15)} ${String(Math.round(p.progress * 100)).padStart(3)}%  ${p.name}`);
  } else if (sub === "status") {
    const d = (await api(`/api/projects/${process.argv[4]}`)) as { project: { name: string; status: string; phase: string; blocker: string | null }; tasks: Array<{ key: string; status: string; type: string; attempts: number }> };
    console.log(c.bold(`${d.project.name}: ${d.project.status} / ${d.project.phase}`));
    if (d.project.blocker) console.log(c.err(d.project.blocker));
    for (const t of d.tasks) console.log(`  ${t.status.padEnd(16)} ${t.type.padEnd(16)} ${t.key} ${c.dim(`(attempts ${t.attempts})`)}`);
  } else if (sub === "input") {
    const id = process.argv[4];
    const text = arg("text");
    if (!id || id.startsWith("--") || !text) {
      console.error('usage: studio project input ID --text "..." [--file PATH]...');
      process.exit(1);
    }
    // Every --file is attached as an image or a text file, by its extension (the server rejects other content).
    const attachments: Array<{ name: string; content: string; encoding: "utf8" | "base64" }> = [];
    process.argv.forEach((a, i) => {
      if (a !== "--file") return;
      const path = process.argv[i + 1];
      if (!path) throw new Error("--file needs a path");
      const name = sanitizeAttachmentName(basename(path));
      const problem = inputAttachmentNameProblem(name);
      if (problem) throw new Error(`${path}: ${problem}`);
      if (name !== basename(path)) console.log(c.dim(`${basename(path)} is attached as ${name}`));
      const encoding = isImageAttachmentName(name) ? "base64" : "utf8";
      attachments.push({ name, content: readFileSync(resolve(path), encoding), encoding });
    });
    const r = (await api(`/api/projects/${id}/inputs`, { text, attachments })) as { seq: number; status: string };
    console.log(c.ok(`input #${r.seq} added (${r.status}); the crew triages it next`));
  } else if (sub === "inputs") {
    if (!process.argv[4] || process.argv[4].startsWith("--")) {
      console.error("usage: studio project inputs ID");
      process.exit(1);
    }
    const rs = (await api(`/api/projects/${process.argv[4]}/inputs`)) as Array<{ seq: number; status: string; decision: string | null; summary: string | null; question: string | null; taskKeys: string[] }>;
    for (const r of rs) console.log(`#${String(r.seq).padEnd(4)} ${r.status.padEnd(15)} ${(r.decision ?? "").padEnd(16)} ${r.question ?? r.summary ?? ""}${r.taskKeys.length ? c.dim(` [${r.taskKeys.join(", ")}]`) : ""}`);
  } else if (["pause", "resume", "cancel", "start"].includes(sub ?? "")) {
    await api(`/api/projects/${process.argv[4]}/${sub}`, {});
    console.log(c.ok(`${sub} sent`));
  } else {
    console.log("usage: studio project create --name N (--assignment TEXT | --file F) [--path EXISTING_DIR | --repo URL | --dir NEW_FOLDER] [--workflow standard|prototype|thorough|game] [--settings JSON] | list | status ID | pause|resume|cancel ID | input ID --text TEXT [--file PATH]... | inputs ID");
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? "help";
  switch (cmd) {
    case "setup":
      return setup();
    case "doctor": {
      let cfg: StudioConfig | null = null;
      try {
        cfg = loadConfig({ repoRoot });
      } catch {
        cfg = null;
      }
      process.exitCode = (await doctor(cfg)) ? 1 : 0;
      return;
    }
    case "start":
      return runServer(true);
    case "remote": {
      const { prepareRemote } = await import("./remote.ts");
      const ready = await prepareRemote(loadConfig({ repoRoot }), { mainTs: join(repoRoot, "apps", "cli", "src", "main.ts"), nodeFlags: NODE_FLAGS, ...c });
      process.exit(ready ? 0 : 1);
    }
    case "server":
      return runServer(false);
    case "worker":
      return runWorker();
    case "project":
      return project();
    case "build-dashboard":
      return buildDashboard(true);
    default:
      console.log(`AICrew Studio CLI (home: ${studioHome()})

  setup      create config/tokens, init database, install browser, build dashboard, diagnostics
  doctor     environment, provider and capability diagnostics
  start      standalone mode: control plane + local worker + dashboard
  remote     before you leave: studio, Tailscale and keep-awake on, address for the phone
  server     control plane only (distributed mode)
  worker     worker only; connects to STUDIO_SERVER_URL with STUDIO_WORKER_TOKEN
  project    create | list | status | pause | resume | cancel | input | inputs`);
  }
}

main().catch((e) => {
  console.error(c.err((e as Error).message));
  process.exit(1);
});
