import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch, platform, totalmem } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { createProviderRegistry } from "@aicrew/providers";
import { createAdapterRegistry } from "@aicrew/adapters";
import { executeTask } from "@aicrew/agent-runtime";
import { assertStudioDirsOutsideInstall, loadConfig, studioReservedDirs, loadMcpServers, redact, registerSecretValues, sleep, type ArtifactRef, type LeasedTask, type ProviderStatus, type StudioConfig } from "@aicrew/shared";
import type { ProviderRegistry } from "@aicrew/provider-sdk";
import type { AdapterRegistry } from "@aicrew/project-sdk";
import { detectCapabilities, sampleResources } from "./detect.ts";

export { detectCapabilities, sampleResources } from "./detect.ts";

interface Running {
  lease: LeasedTask;
  abort: AbortController;
  logs: Array<{ ts: number; stream: string; text: string }>;
  started: number;
}

/**
 * Worker runtime. Connects OUTBOUND to the control plane (no inbound ports),
 * registers its capabilities, heartbeats, leases compatible tasks, streams
 * logs and reports results. Survives control-plane restarts and network
 * failures: completions are persisted locally until acknowledged.
 */
export class WorkerRuntime {
  private cfg: StudioConfig;
  private log: pino.Logger;
  private providers!: ProviderRegistry;
  private adapters!: AdapterRegistry;
  private capabilities: string[] = [];
  private providerStatus: ProviderStatus[] = [];
  private running = new Map<string, Running>();
  private stopping = false;
  private draining = false;
  private pendingDir: string;
  private timers: NodeJS.Timeout[] = [];
  private registered = false;

  constructor(cfg: StudioConfig, logger?: pino.Logger) {
    assertStudioDirsOutsideInstall(cfg); // workspaces never inside the studio installation folder
    this.cfg = cfg;
    this.log = logger ?? pino({ name: `worker:${cfg.workerId}`, level: process.env.LOG_LEVEL ?? "info" });
    this.pendingDir = join(cfg.workspacesDir, ".pending-completions");
    registerSecretValues([cfg.workerToken, cfg.adminToken]);
  }

  private async api<T>(path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const r = await fetch(`${this.cfg.serverUrl}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${this.cfg.workerToken}`, "x-worker-id": this.cfg.workerId, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`${path} → HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return (await r.json()) as T;
  }

  async refreshProviders(): Promise<void> {
    const out: ProviderStatus[] = [];
    for (const p of this.providers.list()) {
      const a: Awaited<ReturnType<typeof p.checkAvailability>> = await p.checkAvailability().catch((e: Error) => ({ installed: false, authenticated: "unknown" as const, available: false, reason: e.message }));
      const caps = await p.getCapabilities().catch(() => null);
      const traits = caps ? { codeEditing: caps.codeEditing, structured: caps.structuredOutput || true, maxComplexity: { light: 1, standard: 2, complex: 3 }[caps.maxComplexity], vision: caps.vision } : undefined;
      out.push({ id: p.id, installed: a.installed, authenticated: a.authenticated, available: a.available, version: a.version, reason: a.reason, models: a.models, traits, checkedAt: Date.now() });
    }
    this.providerStatus = out;
  }

  private redetecting: Promise<void> | null = null;

  /**
   * Re-detects tools and providers (on request from the dashboard, via the heartbeat response) and
   * re-registers, so a newly installed or newly signed-in CLI is used without a restart. Picks up a
   * changed Ollama host from this installation's config.json (OLLAMA_HOST still wins).
   */
  redetect(): Promise<void> {
    this.redetecting ??= (async () => {
      try {
        const fresh = loadConfig({ home: this.cfg.home, repoRoot: this.cfg.repoRoot });
        if (fresh.ollama.host !== this.cfg.ollama.host) {
          this.cfg = { ...this.cfg, ollama: fresh.ollama };
          // Running tasks keep the registry they started with.
          this.providers = await createProviderRegistry({ ollamaHost: this.cfg.ollama.host, ollamaRoleModels: this.cfg.ollama.roleModels, plugins: this.cfg.plugins });
        }
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, "could not re-read config.json; keeping the current provider settings");
      }
      this.capabilities = await detectCapabilities();
      await this.refreshProviders();
      await this.register();
    })()
      .catch((e) => this.log.warn({ err: (e as Error).message }, "re-detection failed"))
      .finally(() => (this.redetecting = null));
    return this.redetecting;
  }

  private caps(): string[] {
    return [...new Set([...this.capabilities, ...this.providerStatus.filter((p) => p.available).map((p) => p.id)])];
  }

  async register(): Promise<void> {
    await this.api("/api/worker/register", {
      workerId: this.cfg.workerId,
      name: this.cfg.workerId,
      platform: platform(),
      architecture: arch(),
      memoryGB: Math.round(totalmem() / 1024 ** 3),
      capabilities: this.caps(),
      maxConcurrentAgents: this.cfg.maxConcurrentAgents,
      providers: this.providerStatus,
      workspacesDir: this.cfg.workspacesDir,
      version: "0.1.0",
      priority: 0,
      schedule: [],
      resources: sampleResources(this.cfg.workspacesDir),
    });
    this.registered = true;
    this.log.info({ caps: this.caps(), providers: this.providerStatus.map((p) => `${p.id}:${p.available ? "ok" : "unavailable"}`) }, "registered with control plane");
  }

  /** MCP session configs (secrets) left behind by a crashed/killed worker: older than an hour is never in use. */
  private removeStaleMcpConfigs(): void {
    const dir = join(this.cfg.home, "run");
    try {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (/^mcp-.*\.json$/.test(f) && Date.now() - statSync(p).mtimeMs > 3_600_000) rmSync(p, { force: true });
      }
    } catch {
      /* no run dir */
    }
  }

  async start(): Promise<void> {
    mkdirSync(this.cfg.workspacesDir, { recursive: true });
    mkdirSync(this.pendingDir, { recursive: true });
    this.removeStaleMcpConfigs();
    this.providers = await createProviderRegistry({ ollamaHost: this.cfg.ollama.host, ollamaRoleModels: this.cfg.ollama.roleModels, plugins: this.cfg.plugins });
    this.adapters = await createAdapterRegistry(this.cfg.plugins);
    this.capabilities = await detectCapabilities();
    await this.refreshProviders();
    await this.connect();
    this.timers.push(setInterval(() => void this.heartbeat(), 10_000));
    this.timers.push(setInterval(() => void this.flushLogs(), 1_000));
    // Automatic detection: newly installed / signed-in providers appear within a few minutes.
    this.timers.push(setInterval(() => void this.refreshProviders().then(() => this.heartbeat(true)), 3 * 60_000));
    this.timers.push(setInterval(() => void this.flushPending(), 15_000));
    void this.leaseLoop();
  }

  /** Registers, retrying with backoff until the control plane is reachable. */
  private async connect(): Promise<void> {
    let delay = 1000;
    while (!this.stopping) {
      try {
        await this.register();
        await this.flushPending();
        return;
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, `control plane unreachable at ${this.cfg.serverUrl}; retrying in ${delay / 1000}s`);
        await sleep(delay);
        delay = Math.min(delay * 2, 30_000);
      }
    }
  }

  private async heartbeat(withProviders = false): Promise<void> {
    if (!this.registered) return;
    try {
      const res = await this.api<{ cancel: string[]; known: boolean; redetect?: boolean }>("/api/worker/heartbeat", {
        workerId: this.cfg.workerId,
        resources: sampleResources(this.cfg.workspacesDir),
        providers: withProviders ? this.providerStatus : undefined,
        runningExecutions: [...this.running.keys()],
        draining: this.draining,
      });
      if (!res.known) {
        this.registered = false;
        await this.connect();
        return;
      }
      if (res.redetect) void this.redetect();
      for (const id of res.cancel) {
        const r = this.running.get(id);
        if (r && !r.abort.signal.aborted) {
          this.log.warn({ executionId: id, task: r.lease.task.key }, "cancellation requested by control plane");
          r.abort.abort();
        }
      }
    } catch (e) {
      this.log.warn({ err: (e as Error).message }, "heartbeat failed");
      if (/HTTP 401|HTTP 403/.test((e as Error).message)) this.log.error("worker token rejected; check STUDIO_WORKER_TOKEN");
    }
  }

  private async leaseLoop(): Promise<void> {
    while (!this.stopping) {
      if (!this.registered || this.draining) {
        await sleep(2000);
        continue;
      }
      const slots = this.cfg.maxConcurrentAgents - this.running.size;
      if (slots <= 0) {
        await sleep(1000);
        continue;
      }
      try {
        const res = await this.api<{ tasks: LeasedTask[] }>("/api/worker/lease", { slots, waitMs: 20_000 }, 35_000);
        for (const lease of res.tasks) this.run(lease);
        if (res.tasks.length === 0) await sleep(250);
      } catch (e) {
        this.log.warn({ err: (e as Error).message }, "lease request failed");
        await sleep(3000);
        if (!this.registered) await this.connect();
      }
    }
  }

  private run(lease: LeasedTask): void {
    const abort = new AbortController();
    const r: Running = { lease, abort, logs: [], started: Date.now() };
    this.running.set(lease.executionId, r);
    this.log.info({ task: lease.task.key, type: lease.task.type, provider: lease.agent?.provider }, "task started");
    const push = (stream: string, text: string) => {
      if (!text) return;
      // Redact on the worker too: secrets known only here (its mcp.json) never leave the machine.
      const clean = redact(text);
      r.logs.push({ ts: Date.now(), stream, text: clean.length > 8000 ? clean.slice(0, 8000) + " …" : clean });
      if (r.logs.length > 2000) r.logs.splice(0, r.logs.length - 2000);
    };
    void executeTask(lease, {
      providers: this.providers,
      adapters: this.adapters,
      workspacesDir: this.cfg.workspacesDir,
      projectsDir: this.cfg.projectsDir,
      reservedDirs: studioReservedDirs(this.cfg),
      mcpServers: () => loadMcpServers(this.cfg.home),
      artifactsDir: join(this.cfg.workspacesDir, ".artifacts"),
      workerCapabilities: this.caps(),
      log: push,
      upload: (a) => this.upload(lease, a),
      signal: abort.signal,
    })
      .then(async (c) => {
        push("system", `finished: ${c.status}${c.error ? ` - ${c.error.slice(0, 500)}` : ""}`);
        await this.flushLogs();
        const completion = { ...c, leaseToken: lease.leaseToken };
        writeFileSync(join(this.pendingDir, `${lease.executionId}.json`), JSON.stringify(completion));
        this.running.delete(lease.executionId);
        await this.flushPending();
        this.log.info({ task: lease.task.key, status: c.status, ms: Date.now() - r.started }, "task finished");
      })
      .catch((e) => {
        this.running.delete(lease.executionId);
        this.log.error({ err: e }, "task runner crashed");
      });
  }

  /** Delivers persisted completions (survives control-plane outages and worker restarts). */
  private flushing: Promise<void> | null = null;

  /** Single-flight: interval, run() and connect() may all request a flush. */
  private flushPending(): Promise<void> {
    this.flushing ??= this.doFlushPending()
      .catch((e) => this.log.warn({ err: (e as Error).message }, "pending completion flush failed"))
      .finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async doFlushPending(): Promise<void> {
    if (!existsSync(this.pendingDir)) return;
    for (const f of readdirSync(this.pendingDir)) {
      if (!f.endsWith(".json")) continue;
      const path = join(this.pendingDir, f);
      const executionId = f.slice(0, -5);
      try {
        const body = JSON.parse(readFileSync(path, "utf8"));
        const res = await this.api<{ accepted: boolean; reason?: string }>(`/api/worker/executions/${executionId}/complete`, body, 60_000);
        if (!res.accepted) this.log.warn({ executionId, reason: res.reason }, "completion rejected (stale/duplicate)");
        rmSync(path, { force: true });
      } catch (e) {
        const age = existsSync(path) ? Date.now() - statSync(path).mtimeMs : 0;
        if (age > 7 * 24 * 3_600_000) rmSync(path, { force: true });
        this.log.warn({ executionId, err: (e as Error).message }, "completion delivery failed; will retry");
      }
    }
  }

  private async flushLogs(): Promise<void> {
    for (const [id, r] of this.running) {
      if (r.logs.length === 0) continue;
      const entries = r.logs.splice(0, r.logs.length);
      try {
        await this.api(`/api/worker/executions/${id}/logs`, { leaseToken: r.lease.leaseToken, entries });
      } catch {
        r.logs.unshift(...entries.slice(-500)); // keep the most recent lines for the next attempt
      }
    }
  }

  private async upload(lease: LeasedTask, a: ArtifactRef): Promise<string | null> {
    const size = statSync(a.workerPath).size;
    if (size > 8 * 1024 * 1024) return null; // large artifacts stay on the worker
    const res = await this.api<{ storedPath: string }>(`/api/worker/executions/${lease.executionId}/artifacts`, {
      leaseToken: lease.leaseToken,
      name: a.name,
      kind: a.kind,
      mimeType: a.mimeType ?? null,
      contentBase64: readFileSync(a.workerPath).toString("base64"),
    });
    return res.storedPath;
  }

  /** Graceful shutdown: stop leasing, cancel running work (re-queued without penalty), report, exit. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.draining = true;
    await this.heartbeat();
    this.stopping = true;
    for (const r of this.running.values()) r.abort.abort();
    const deadline = Date.now() + 20_000;
    while (this.running.size && Date.now() < deadline) await sleep(250);
    await this.flushLogs();
    await this.flushPending();
    for (const t of this.timers) clearInterval(t);
    this.log.info("worker stopped");
  }

  /** Crash path: kill every agent/command process tree synchronously (no orphans editing worktrees). */
  emergencyStop(): void {
    this.stopping = true;
    for (const r of this.running.values()) r.abort.abort();
  }

  status() {
    return { workerId: this.cfg.workerId, capabilities: this.caps(), providers: this.providerStatus, running: [...this.running.values()].map((r) => r.lease.task.key) };
  }
}
