/**
 * `studio remote`: one command before leaving the computer. Connects Tailscale, publishes the
 * dashboard inside the tailnet (`tailscale serve`, never `funnel`), makes sure the studio runs and
 * the Mac stays awake, then says whether it can be controlled from a phone.
 * The studio keeps listening on 127.0.0.1; the admin token is never printed here.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, openSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StudioConfig } from "@aicrew/shared";

export interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string };
  Peer?: Record<string, { OS?: string; Online?: boolean }> | null;
}

export interface ServeConfig {
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
}

export type ServeState = { kind: "ready"; url: string } | { kind: "missing" } | { kind: "taken"; target: string } | { kind: "funnel" };

/** What this computer's HTTPS address in the tailnet points to. */
export function serveState(serve: ServeConfig, dnsName: string, port: number): ServeState {
  const host = dnsName.replace(/\.$/, "");
  // Funnel on any address that leads to the studio would publish the dashboard on the internet.
  const targetsStudio = (proxy?: string) => new RegExp(`^https?(\\+insecure)?://(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}(/|$)`).test(proxy ?? "");
  for (const [address, web] of Object.entries(serve.Web ?? {})) {
    if (serve.AllowFunnel?.[address] && Object.values(web.Handlers ?? {}).some((h) => targetsStudio(h.Proxy))) return { kind: "funnel" };
  }
  if (serve.AllowFunnel?.[`${host}:443`]) return { kind: "funnel" };
  const handlers = serve.Web?.[`${host}:443`]?.Handlers ?? {};
  if (targetsStudio(handlers["/"]?.Proxy)) return { kind: "ready", url: `https://${host}` };
  const other = Object.values(handlers)[0];
  return other ? { kind: "taken", target: other.Proxy ?? "something else" } : { kind: "missing" };
}

export interface WorkerInfo {
  status?: string;
  capabilities?: string[];
  providers?: Array<{ id: string; available?: boolean }>;
  resources?: { diskFreeGB?: number; onBattery?: boolean; batteryPercent?: number | null } | null;
}

/** Problems stop the work; warnings only limit it. */
export function assessWorkers(workers: WorkerInfo[]): { problems: string[]; warnings: string[]; providers: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const online = workers.filter((w) => w.status === "online");
  const providers = [...new Set(online.flatMap((w) => (w.providers ?? []).filter((p) => p.available).map((p) => p.id)))];
  if (!online.length) return { problems: ["no worker is online"], warnings, providers };
  if (!providers.length) problems.push("no AI provider is signed in: run `claude`, then /login (or `codex login`)");
  const disk = Math.max(...online.map((w) => w.resources?.diskFreeGB ?? Infinity));
  if (disk < 2) problems.push(`only ${disk.toFixed(1)} GB of disk space left: no new tasks start below 2 GB`);
  else if (disk < 15) warnings.push(`only ${disk.toFixed(1)} GB of disk space left: a larger project may fill it`);
  if (online.every((w) => w.resources?.onBattery)) warnings.push("running on battery: plug the charger in, no new tasks start below 20 %");
  if (!online.some((w) => w.capabilities?.includes("playwright"))) warnings.push("the browser for visual checks is missing: run `pnpm run setup`");
  return { problems, warnings, providers };
}

/** Does `pmset -g assertions` show a caffeinate that watches this process? */
export function keptAwake(assertions: string, pid: number): boolean {
  return new RegExp(`caffeinate asserting on behalf of .*(\\(pid ${pid}\\)|Process ID ${pid}\\b)`).test(assertions);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(seconds: number, probe: () => T | null | Promise<T | null>): Promise<T | null> {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const v = await probe();
    if (v !== null || Date.now() >= end) return v;
    await sleep(1000);
  }
}

function run(cmd: string, args: string[], timeout = 15_000): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

async function isStudio(base: string, timeoutMs = 2000): Promise<boolean> {
  return fetch(`${base}/api/health`, { signal: AbortSignal.timeout(timeoutMs) })
    .then(async (r) => r.ok && ((await r.json()) as { service?: string }).service === "aicrew-studio")
    .catch(() => false);
}

/** The LaunchAgent from docs/remote-access.md, if it starts this installation. */
function launchAgent(mainTs: string): { label: string; plist: string } | null {
  const dir = join(homedir(), "Library", "LaunchAgents");
  if (process.platform !== "darwin" || !existsSync(dir)) return null;
  const file = readdirSync(dir).find((f) => f.endsWith("aicrew-studio.plist") && readFileSync(join(dir, f), "utf8").includes(mainTs));
  return file ? { label: file.replace(/\.plist$/, ""), plist: join(dir, file) } : null;
}

function startStudio(cfg: StudioConfig, mainTs: string, nodeFlags: string[]): void {
  const agent = launchAgent(mainTs);
  if (agent) {
    const domain = `gui/${process.getuid!()}`;
    if (run("launchctl", ["print", `${domain}/${agent.label}`]).ok) run("launchctl", ["kickstart", `${domain}/${agent.label}`]);
    else run("launchctl", ["bootstrap", domain, agent.plist]);
    return;
  }
  // No autostart: a background process that outlives this terminal. The log contains the token.
  const logFile = join(cfg.home, "studio.log");
  const log = openSync(logFile, "a", 0o600);
  chmodSync(logFile, 0o600);
  spawn(process.execPath, [...nodeFlags, mainTs, "start", "--no-open"], { detached: true, stdio: ["ignore", log, log] }).unref();
}

async function connectTailscale(note: (s: string) => void): Promise<{ bin: string; status: TailscaleStatus } | string> {
  const appCli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  const bin = run("tailscale", ["version"]).ok ? "tailscale" : existsSync(appCli) ? appCli : null;
  if (!bin) return "Tailscale is not installed: https://tailscale.com/download";
  const read = (): TailscaleStatus | null => {
    try {
      return JSON.parse(run(bin, ["status", "--json"]).out) as TailscaleStatus;
    } catch {
      return null;
    }
  };
  const running = () => {
    const s = read();
    return s?.BackendState === "Running" && s.Self?.DNSName ? s : null;
  };
  let status = running();
  if (!status) {
    note("connecting Tailscale...");
    if (process.platform === "darwin" && !read()) {
      run("open", ["-g", "-a", "Tailscale"]);
      await until(20, read);
    }
    // Without flags this only connects and changes no settings; it prints a link if a sign-in is needed.
    spawnSync(bin, ["up"], { stdio: "inherit", timeout: 120_000 });
    status = await until(15, running);
  }
  return status ? { bin, status } : "Tailscale did not connect: open the Tailscale app and choose Connect";
}

export async function prepareRemote(cfg: StudioConfig, o: { mainTs: string; nodeFlags: string[]; ok: (s: string) => string; warn: (s: string) => string; err: (s: string) => string; dim: (s: string) => string; bold: (s: string) => string }): Promise<boolean> {
  const problems: string[] = [];
  const good = (s: string) => console.log(o.ok(s));
  const bad = (s: string) => (problems.push(s), console.log(o.err(s)));
  const note = (s: string) => console.log(o.dim(s));
  const base = `${cfg.tls ? "https" : "http"}://127.0.0.1:${cfg.port}`;

  // 1. Studio
  let up = await isStudio(base);
  if (!up) {
    note("starting the studio...");
    startStudio(cfg, o.mainTs, o.nodeFlags);
    up = (await until(90, async () => ((await isStudio(base)) ? true : null))) ?? false;
  }
  if (up) good("studio is running");
  else bad(`studio did not start: see ${join(cfg.home, "studio.log")}`);

  // 2. Worker, providers, disk, battery (a fresh worker needs a moment to register)
  const warnings: string[] = [];
  if (up) {
    const workers = () =>
      fetch(`${base}/api/workers`, { headers: { authorization: `Bearer ${cfg.adminToken}` }, signal: AbortSignal.timeout(5000) })
        .then(async (r) => (r.ok ? ((await r.json()) as WorkerInfo[]) : []))
        .catch(() => [] as WorkerInfo[]);
    await until(30, async () => (assessWorkers(await workers()).providers.length ? true : null));
    const a = assessWorkers(await workers());
    if (a.providers.length) good(`AI providers: ${a.providers.join(", ")}`);
    a.problems.forEach(bad);
    warnings.push(...a.warnings);
  }

  // 3. Keep the Mac awake for as long as the studio runs
  if (up && process.platform === "darwin") {
    const pid = Number(run("lsof", ["-nP", `-tiTCP:${cfg.port}`, "-sTCP:LISTEN"]).out.trim().split("\n")[0]);
    const awake = () => (pid > 0 && keptAwake(run("pmset", ["-g", "assertions"]).out, pid) ? true : null);
    if (pid > 0 && !awake()) spawn("caffeinate", ["-is", "-w", String(pid)], { detached: true, stdio: "ignore" }).unref();
    if (await until(3, awake)) good("the Mac stays awake while the studio runs (keep the lid open)");
    else bad("could not keep the Mac awake");
  }

  // 4. Tailscale and the address for the phone
  let url: string | null = null;
  const ts = await connectTailscale(note);
  if (typeof ts === "string") bad(ts);
  else {
    good("Tailscale is connected");
    const state = (): ServeState => {
      const r = run(ts.bin, ["serve", "status", "--json"]);
      return serveState(r.ok && r.out.trim() ? (JSON.parse(r.out) as ServeConfig) : {}, ts.status.Self!.DNSName!, cfg.port);
    };
    let s = state();
    if (s.kind === "missing" && up) {
      note("setting up the address for the phone...");
      spawnSync(ts.bin, ["serve", "--bg", cfg.tls ? `https+insecure://localhost:${cfg.port}` : String(cfg.port)], { stdio: "inherit", timeout: 120_000 });
      s = state();
    }
    if (s.kind === "ready") url = s.url;
    else if (s.kind === "funnel") bad("Tailscale Funnel is on, the dashboard may be public on the internet: run `tailscale funnel reset`");
    else if (s.kind === "taken") bad(`the Tailscale address already leads to ${s.target}; it was left as it is`);
    else if (up) bad("the address for the phone could not be set up: see docs/remote-access.md");
    if (url && up) {
      const address = url;
      // The first visit can wait for the HTTPS certificate.
      if (await until(45, async () => ((await isStudio(address, 15_000)) ? true : null))) good("the dashboard answers on its Tailscale address");
      else bad(`the dashboard does not answer on ${address}`);
    }
    // Read again: right after connecting the other devices still look offline.
    const readPhones = () => {
      const r = run(ts.bin, ["status", "--json"]);
      return Object.values((r.ok ? (JSON.parse(r.out) as TailscaleStatus) : ts.status).Peer ?? {}).filter((p) => /^(android|ios)$/i.test(p.OS ?? ""));
    };
    const phones = (await until(5, () => { const p = readPhones(); return p.some((x) => x.Online) ? p : null; })) ?? readPhones();
    if (!phones.length) warnings.push("no phone in your Tailscale network yet: install Tailscale there and sign in to the same account");
    else if (!phones.some((p) => p.Online)) warnings.push("the phone is not connected: turn Tailscale on there");
  }

  for (const w of warnings) console.log(o.warn(w));
  if (problems.length) console.log(o.bold(`\nNot ready yet: ${problems.length} problem(s) above.\n`));
  else console.log(`${o.bold("\nReady. Open on the phone:")} ${url}\n`);
  return problems.length === 0;
}
