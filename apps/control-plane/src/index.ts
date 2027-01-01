import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { discoverMcpServers } from "./mcp-import.ts";
import { join, resolve, basename, extname, isAbsolute, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { z, ZodError } from "zod";
import { Store } from "@aicrew/persistence";
import { Catalog, NotFoundError, Orchestrator } from "@aicrew/orchestrator";
import type { Skill } from "@aicrew/skills-engine";
import {
  ExecutionCompletion,
  Heartbeat,
  LogChunk,
  newId,
  assertStudioDirsOutsideInstall,
  isInsidePath,
  isInsidePathReal,
  pathsOverlap,
  studioReservedDirs,
  loadMcpServers,
  maskMcpServer,
  McpServer,
  mcpLaunchChanged,
  mergeMcpSecrets,
  redact,
  registerSecretValues,
  saveMcpServers,
  resolveFolderInput,
  updateConfigFile,
  BUILTIN_PROVIDERS,
  WORKER_CAPABILITIES,
  isValidModelId,
  sniffImageType,
  ProviderSettingsInput,
  WorkerRegistration,
  MAX_LEASE_SLOTS,
  MAX_LIGHT_SLOTS,
  MAX_WORKER_CONCURRENCY,
  type StudioConfig,
} from "@aicrew/shared";
import { addProtectedRoots, probeMcpServer, readableGrantProblem, sandboxSupport } from "@aicrew/security";

export interface ControlPlane {
  app: FastifyInstance;
  store: Store;
  orchestrator: Orchestrator;
  close: () => Promise<void>;
  url: string;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7);
  return null;
}

const SlotsBody = z.object({ slots: z.number().int().min(0).max(MAX_LEASE_SLOTS), waitMs: z.number().int().min(0).max(30_000).default(0) });

/**
 * The control plane: authentication, worker registration, scheduling (via
 * the orchestrator), project metadata, workflow state, event routing,
 * heartbeats and dashboard communication. It never runs inference, builds,
 * tests, browsers or engines.
 */
export async function startControlPlane(cfg: StudioConfig, opts: { listen?: boolean; dashboardDir?: string; tickMs?: number; logger?: boolean | object; persistSettings?: boolean; localWorker?: boolean } = {}): Promise<ControlPlane> {
  registerSecretValues([cfg.adminToken, cfg.workerToken]);
  // Nothing the studio stores or builds may end up inside its own installation folder (its git repository).
  assertStudioDirsOutsideInstall(cfg);
  const reservedDirs = studioReservedDirs(cfg);
  mkdirSync(cfg.home, { recursive: true });
  const store = new Store(cfg.dbPath);
  const catalog = new Catalog(cfg.repoRoot, join(cfg.home, "catalog"));
  // Optional provider overrides of this installation (config.json); empty = detected providers as they are.
  let providerSettings: ProviderSettingsInput = {
    disabled: cfg.providers.disabled.filter((x): x is ProviderSettingsInput["disabled"][number] => (BUILTIN_PROVIDERS as readonly string[]).includes(x)),
    order: cfg.providers.order.filter((x): x is ProviderSettingsInput["order"][number] => (BUILTIN_PROVIDERS as readonly string[]).includes(x)),
    models: Object.fromEntries(Object.entries(cfg.providers.models).filter(([k, v]) => (BUILTIN_PROVIDERS as readonly string[]).includes(k) && isValidModelId(v))),
    ollama: { host: cfg.ollama.host, roleModels: Object.fromEntries(Object.entries(cfg.ollama.roleModels).filter(([, v]) => isValidModelId(v))) },
  };
  const app = Fastify({
    logger: opts.logger ?? { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization"] },
    // Per-request logs would be dominated by worker polling; errors are still logged.
    logController: new LogController({ disableRequestLogging: process.env.LOG_REQUESTS !== "1" }),
    bodyLimit: 32 * 1024 * 1024,
    ...(cfg.tls ? { https: { cert: readFileSync(cfg.tls.cert), key: readFileSync(cfg.tls.key) } } : {}),
  }) as unknown as FastifyInstance;
  let projectsDir = cfg.projectsDir;
  // Without a local worker (distributed mode) a server-side default path may not exist on the
  // remote home worker: only an explicitly configured root is used; otherwise new projects stay
  // inside the worker's own workspace (legacy layout).
  let projectsDirActive = opts.localWorker !== false || cfg.projectsDirExplicit;
  const orchestrator = new Orchestrator({
    store,
    catalog,
    dataDir: cfg.dataDir,
    projectsDir: () => (projectsDirActive ? projectsDir : null),
    reservedDirs,
    connectedMcp: () => loadMcpServers(cfg.home).filter((m) => m.enabled).map((m) => m.name),
    providerSettings: () => ({ disabled: providerSettings.disabled, order: providerSettings.order, models: providerSettings.models as Record<string, string>, ollamaRoleModels: providerSettings.ollama.roleModels }),
    log: (level, msg, data) => app.log[level]({ data }, msg),
  });
  if (catalog.errors.length) app.log.warn({ errors: catalog.errors }, "catalog load errors");
  // Projects created before the installation folder was reserved: warn, never move or delete anything.
  for (const p of store.listProjects()) {
    if (p.status === "cancelled") continue;
    const inside = [p.sourcePath, p.repoPath].filter((x): x is string => Boolean(x && isAbsolute(x) && pathsOverlap(x, cfg.installRoot)));
    if (inside.length) app.log.warn({ projectId: p.id, paths: inside, installRoot: cfg.installRoot }, `project "${p.name}" has its folder inside the AICrew Studio installation folder; move it outside the studio folder`);
  }

  // ---------------------------------------------------------------- auth
  app.addHook("onRequest", async (req, reply) => {
    const url = req.url.split("?")[0];
    if (!url.startsWith("/api/") && url !== "/ws") return; // static dashboard assets
    if (url === "/api/health") return;
    const q = (req.query as Record<string, string> | undefined) ?? {};
    if (url.startsWith("/api/worker/")) {
      const t = bearer(req);
      if (!t || !safeEqual(t, cfg.workerToken)) return reply.code(401).send({ error: "invalid worker token" });
      return;
    }
    // Query tokens only for GET resources that browsers cannot fetch with headers (WebSocket, <img>).
    const t = bearer(req) ?? (req.method === "GET" && (url === "/ws" || url.startsWith("/api/artifacts/")) ? (q.token ?? null) : null);
    if (!t || !safeEqual(t, cfg.adminToken)) return reply.code(401).send({ error: "authentication required" });
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: "validation failed", issues: err.issues });
    if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    app.log.error(err as Error);
    return reply.code(500).send({ error: "internal error" });
  });

  await app.register(websocket);

  // ---------------------------------------------------------------- websocket
  const sockets = new Set<{ send: (s: string) => void; readyState: number }>();
  let queue: Array<{ kind: string; projectId?: string | null; payload: unknown }> = [];
  store.onChange((e) => {
    if (sockets.size === 0) return;
    queue.push(e);
  });
  const flush = setInterval(() => {
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    const msg = JSON.stringify({ type: "batch", events: batch.slice(-500) });
    for (const s of sockets) if (s.readyState === 1) s.send(msg);
  }, 250);
  app.get("/ws", { websocket: true }, (socket) => {
    sockets.add(socket as never);
    socket.send(JSON.stringify({ type: "hello", ts: Date.now() }));
    socket.on("close", () => sockets.delete(socket as never));
  });

  // ---------------------------------------------------------------- public
  app.get("/api/health", async () => ({ ok: true, service: "aicrew-studio", version: "0.1.0", time: Date.now() }));

  // ---------------------------------------------------------------- dashboard API
  const projectSummary = (id: string) => {
    const p = store.getProject(id)!;
    const tasks = store.listTasks(id);
    const work = tasks.filter((t) => ["implement", "repair", "docs", "conflict"].includes(t.type));
    const done = work.filter((t) => t.status === "COMPLETED").length;
    const gates = store.latestGates(id);
    return {
      ...p,
      taskCounts: tasks.reduce<Record<string, number>>((acc, t) => ((acc[t.status] = (acc[t.status] ?? 0) + 1), acc), {}),
      progress: progressOf(p.phase, p.status, done, work.length),
      workTotal: work.length,
      workDone: done,
      failedTasks: tasks.filter((t) => t.status === "BLOCKED" || t.status === "FAILED").length,
      gates: gates.map((g) => ({ gate: g.gate, status: g.status })),
      artifactCount: store.listArtifacts(id).length,
      running: tasks.filter((t) => t.status === "RUNNING" || t.status === "QUEUED").length,
    };
  };

  app.get("/api/overview", async () => {
    const projects = store.listProjects().map((p) => projectSummary(p.id));
    return { projects, workers: store.listWorkers(), metrics: store.metrics(), recentEvents: store.listEvents(null, 50) };
  });
  app.get("/api/projects", async () => store.listProjects().map((p) => projectSummary(p.id)));
  app.post("/api/projects", async (req, reply) => reply.code(201).send(orchestrator.createProject(req.body)));
  app.get<{ Params: { id: string } }>("/api/projects/:id", async (req) => {
    const id = req.params.id;
    if (!store.getProject(id)) throw new NotFoundError("project not found");
    return {
      project: projectSummary(id),
      tasks: store.listTasks(id),
      executions: store.listExecutions({ projectId: id, limit: 300 }),
      gates: store.listGateResults(id).map((g) => ({ ...g, output: g.output ? g.output.slice(-4000) : null })),
      findings: store.listFindings(id),
      criteria: store.listCriteria(id),
      artifacts: store.listArtifacts(id),
      docs: store.listDocs(id),
      events: store.listEvents(id, 300),
      inputs: store.listInputs(id),
    };
  });
  for (const action of ["start", "pause", "resume", "cancel"] as const) {
    app.post<{ Params: { id: string } }>(`/api/projects/:id/${action}`, async (req) => {
      const m = { start: "startProject", pause: "pauseProject", resume: "resumeProject", cancel: "cancelProject" } as const;
      return orchestrator[m[action]](req.params.id);
    });
  }
  app.post<{ Params: { id: string } }>("/api/projects/:id/replan", async (req) => {
    const { reason } = z.object({ reason: z.string().min(1).max(4000) }).parse(req.body);
    return orchestrator.replanProject(req.params.id, reason);
  });
  /** "Add input": new requirements, changes or answers for a running or finished project (text + attached text files and images). */
  app.post<{ Params: { id: string } }>("/api/projects/:id/inputs", { bodyLimit: 25 * 1024 * 1024 }, async (req, reply) => {
    const input = orchestrator.addInput(req.params.id, req.body);
    store.audit({ projectId: input.projectId, actor: "admin", action: "project.input", detail: `input #${input.seq} (${input.text.length} chars, ${input.attachments.length} attachment(s))` });
    return reply.code(201).send(input);
  });
  app.get<{ Params: { id: string } }>("/api/projects/:id/inputs", async (req) => orchestrator.listInputs(req.params.id));
  app.get<{ Params: { id: string; seq: string; name: string } }>("/api/projects/:id/inputs/:seq/images/:name", async (req, reply) => {
    const image = orchestrator.inputImage(req.params.id, Number(req.params.seq), req.params.name);
    if (!image) throw new NotFoundError("image not found");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return reply.type(sniffImageType(image) ?? "application/octet-stream").send(image);
  });
  /** Lets delivery update the main branch of a project waiting for approval (settings.deliveryRequiresApproval). */
  app.post<{ Params: { id: string } }>("/api/projects/:id/approve-delivery", async (req) => {
    const p = orchestrator.approveDelivery(req.params.id);
    store.audit({ projectId: p.id, actor: "admin", action: "delivery.approve", detail: `delivery approved for ${p.name}` });
    return p;
  });
  app.patch<{ Params: { id: string } }>("/api/projects/:id/settings", async (req) => orchestrator.updateSettings(req.params.id, z.record(z.string(), z.unknown()).parse(req.body)));
  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (req, reply) => {
    const p = store.getProject(req.params.id);
    if (!p) throw new NotFoundError("project not found");
    if (p.status === "running") return reply.code(409).send({ error: "pause or cancel the project first" });
    store.deleteProject(p.id);
    return { deleted: true, note: "Studio records removed; the git repository and workspace on the worker are left untouched." };
  });
  app.get<{ Params: { id: string }; Querystring: { limit?: string; types?: string } }>("/api/projects/:id/events", async (req) =>
    store.listEvents(req.params.id, Number(req.query.limit ?? 300), req.query.types?.split(",")),
  );
  app.get<{ Params: { id: string; "*": string } }>("/api/projects/:id/docs/*", async (req, reply) => {
    const c = store.getDoc(req.params.id, req.params["*"]);
    if (c === null) throw new NotFoundError("document not found");
    return reply.type(req.params["*"].endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8").send(c);
  });
  app.get<{ Params: { id: string } }>("/api/projects/:id/report", async (req, reply) => {
    const c = store.getDoc(req.params.id, "final-report.md") ?? store.getDoc(req.params.id, "blocker-report.md");
    if (!c) throw new NotFoundError("no report yet");
    return reply.type("text/markdown; charset=utf-8").send(c);
  });
  app.get<{ Params: { id: string } }>("/api/projects/:id/export", async (req, reply) => {
    const id = req.params.id;
    const p = store.getProject(id);
    if (!p) throw new NotFoundError("project not found");
    const docs = Object.fromEntries(store.listDocs(id).filter((d) => !d.path.startsWith("references-bin/")).map((d) => [d.path, store.getDoc(id, d.path)]));
    const bundle = {
      exportedAt: new Date().toISOString(),
      project: p,
      tasks: store.listTasks(id),
      executions: store.listExecutions({ projectId: id, limit: 5000 }),
      gates: store.listGateResults(id),
      findings: store.listFindings(id),
      criteria: store.listCriteria(id),
      artifacts: store.listArtifacts(id),
      inputs: store.listInputs(id),
      events: store.listEvents(id, 5000),
      audit: store.listAudit(id, 5000),
      docs,
    };
    return reply.header("content-disposition", `attachment; filename="${p.slug}-export.json"`).send(bundle);
  });
  app.get<{ Params: { id: string } }>("/api/projects/:id/audit", async (req) => store.listAudit(req.params.id, 1000));

  app.post<{ Params: { id: string } }>("/api/tasks/:id/retry", async (req) => orchestrator.retryTask(req.params.id));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (req) => orchestrator.cancelTask(req.params.id));
  app.patch<{ Params: { id: string } }>("/api/tasks/:id", { bodyLimit: 128 * 1024 }, async (req) => {
    const body = z
      .strictObject({
        acceptanceCriteria: z.array(z.string().trim().min(1).max(2000)).max(50).optional(),
        // Clamped by the engine to the band of agent-planned work (TASK_PRIORITY), not rejected.
        priority: z.number().int().optional(),
      })
      .refine((b) => b.acceptanceCriteria !== undefined || b.priority !== undefined, "acceptanceCriteria or priority is required")
      .parse(req.body);
    const before = store.getTask(req.params.id);
    if (!before) throw new NotFoundError("task not found");
    // All-or-nothing: every requested change is checked before anything is written (one transaction).
    if (body.priority !== undefined) orchestrator.assertPriorityEditable(before);
    const t = store.tx(() => {
      let cur = before;
      if (body.acceptanceCriteria !== undefined) cur = orchestrator.updateTaskCriteria(before.id, body.acceptanceCriteria);
      if (body.priority !== undefined) cur = orchestrator.updateTaskPriority(before.id, body.priority);
      return cur;
    });
    if (body.acceptanceCriteria !== undefined) store.audit({ projectId: t.projectId, actor: "admin", action: "task.update", detail: `${t.key}: acceptance criteria (${body.acceptanceCriteria.length})` });
    if (body.priority !== undefined) store.audit({ projectId: t.projectId, actor: "admin", action: "task.update", detail: `${t.key}: priority ${before.priority} -> ${t.priority}` });
    return t;
  });
  app.get<{ Querystring: { projectId?: string; status?: string; limit?: string } }>("/api/executions", async (req) =>
    store.listExecutions({ projectId: req.query.projectId, status: req.query.status, limit: Number(req.query.limit ?? 200) }),
  );
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/api/executions/:id/logs", async (req) => store.getLogs(req.params.id, Number(req.query.after ?? 0)));

  app.get("/api/workers", async () => store.listWorkers());
  app.post<{ Params: { id: string } }>("/api/workers/:id/limit", async (req) => {
    const body = z
      .object({ maxConcurrent: z.number().int().min(0).max(MAX_WORKER_CONCURRENCY).optional(), lightSlots: z.number().int().min(0).max(MAX_LIGHT_SLOTS).optional() })
      .refine((b) => b.maxConcurrent !== undefined || b.lightSlots !== undefined, "maxConcurrent or lightSlots is required")
      .parse(req.body);
    if (!store.getWorker(req.params.id)) throw new NotFoundError("worker not found");
    if (body.maxConcurrent !== undefined) orchestrator.setWorkerLimit(req.params.id, body.maxConcurrent);
    if (body.lightSlots !== undefined) orchestrator.setWorkerLightSlots(req.params.id, body.lightSlots);
    return store.getWorker(req.params.id);
  });
  app.get("/api/providers", async () => {
    const cooldowns = store.providerCooldowns();
    const stats = store.metrics().byProvider;
    return { workers: store.listWorkers().map((w) => ({ workerId: w.id, status: w.status, providers: w.providers })), cooldowns, stats };
  });
  // ---------------------------------------------------------------- provider settings (optional overrides)
  app.get("/api/provider-settings", async () => ({ ...providerSettings, ollamaHostFromEnv: Boolean(process.env.OLLAMA_HOST) }));
  app.put("/api/provider-settings", async (req) => {
    const next = ProviderSettingsInput.parse(req.body);
    if (opts.persistSettings !== false) {
      updateConfigFile({ providers: { disabled: next.disabled, order: next.order, models: next.models as Record<string, string> }, ollama: next.ollama }, cfg.home);
    }
    const hostChanged = next.ollama.host !== providerSettings.ollama.host;
    providerSettings = next;
    store.audit({
      actor: "admin",
      action: "providers.settings",
      detail: `disabled=[${next.disabled.join(",")}] order=[${next.order.join(",")}] models=${JSON.stringify(next.models)} ollama=${next.ollama.host} roleModels=${Object.keys(next.ollama.roleModels).length}`,
    });
    // The Ollama host is used by the workers: they pick it up when they re-detect.
    if (hostChanged) orchestrator.requestRedetect();
    return { ...providerSettings, ollamaHostFromEnv: Boolean(process.env.OLLAMA_HOST) };
  });
  /** Asks workers to re-detect tools and providers now (delivered with their next heartbeat, within ~10 s). */
  app.post("/api/providers/redetect", async (req) => {
    const { workerId } = z.object({ workerId: z.string().max(80).optional() }).strict().parse(req.body ?? {});
    const workers = orchestrator.requestRedetect(workerId);
    store.audit({ actor: "admin", action: "providers.redetect", detail: workers.join(", ") || "no online worker" });
    return { requested: workers };
  });

  // ---------------------------------------------------------------- roles and skills (user catalog in $STUDIO_HOME/catalog)
  const agentView = (a: (typeof catalog.agents extends Map<string, infer V> ? V : never)) => ({ ...a, source: catalog.agentSource(a.id) });
  const skillView = ({ path: _p, ...s }: Skill) => ({ ...s, source: catalog.skillSource(s.name) });
  const catalogId = (req: FastifyRequest) => (req.params as { id: string }).id;
  const CATALOG_BODY = { bodyLimit: 256 * 1024 };
  app.get("/api/catalog/meta", async () => ({ capabilities: WORKER_CAPABILITIES, providers: BUILTIN_PROVIDERS, adapters: ["generic", "nodejs", "react", "react-native", "python", "dotnet", "unity", "unreal", "blender"], categories: ["management", "engineering", "quality", "custom"] }));
  app.get("/api/agents", async () => [...catalog.agents.values()].map(agentView));
  app.post("/api/agents", CATALOG_BODY, async (req, reply) => {
    const body = z.object({ id: z.string() }).passthrough().parse(req.body);
    const def = catalog.saveAgent(body.id, body, { create: true });
    store.audit({ actor: "admin", action: "catalog.role.create", detail: def.id });
    return reply.code(201).send(agentView(def));
  });
  app.put("/api/agents/:id", CATALOG_BODY, async (req) => {
    const id = catalogId(req);
    const before = catalog.agentSource(id);
    const def = catalog.saveAgent(id, z.record(z.string(), z.unknown()).parse(req.body));
    store.audit({ actor: "admin", action: before === "builtin" && catalog.agentSource(id) === "overridden" ? "catalog.role.override" : "catalog.role.update", detail: id });
    return agentView(def);
  });
  app.delete("/api/agents/:id", async (req) => {
    const id = catalogId(req);
    const now = catalog.deleteAgent(id);
    store.audit({ actor: "admin", action: now === "builtin" ? "catalog.role.reset" : "catalog.role.delete", detail: id });
    return { ok: true, id, source: now };
  });
  app.get("/api/skills", async () => [...catalog.skills.values()].map(skillView));
  app.post("/api/skills", CATALOG_BODY, async (req, reply) => {
    const { id, ...rest } = z.object({ id: z.string() }).passthrough().parse(req.body);
    const s = catalog.saveSkill(id, rest, { create: true });
    store.audit({ actor: "admin", action: "catalog.skill.create", detail: id });
    return reply.code(201).send(skillView(s));
  });
  app.put("/api/skills/:id", CATALOG_BODY, async (req) => {
    const id = catalogId(req);
    const s = catalog.saveSkill(id, req.body);
    store.audit({ actor: "admin", action: catalog.skillSource(id) === "overridden" ? "catalog.skill.override" : "catalog.skill.update", detail: id });
    return skillView(s);
  });
  app.delete("/api/skills/:id", async (req) => {
    const id = catalogId(req);
    const now = catalog.deleteSkill(id);
    store.audit({ actor: "admin", action: now === "builtin" ? "catalog.skill.reset" : "catalog.skill.delete", detail: id });
    return { ok: true, id, source: now };
  });
  const WF_ORDER = ["standard", "prototype", "thorough", "game"];
  const wfRank = (id: string) => (WF_ORDER.includes(id) ? WF_ORDER.indexOf(id) : WF_ORDER.length);
  app.get("/api/workflows", async () =>
    [...catalog.workflows.values()].sort((a, b) => wfRank(a.id) - wfRank(b.id) || a.id.localeCompare(b.id)).map(({ path: _p, ...w }) => w),
  );
  app.get("/api/metrics", async () => store.metrics());
  app.get("/api/lessons", async () => store.listLessons(500));
  app.post<{ Params: { id: string } }>("/api/lessons/:id", async (req) => {
    const { status } = z.object({ status: z.enum(["accepted", "rejected", "proposed"]) }).parse(req.body);
    store.updateLesson(req.params.id, status);
    store.audit({ actor: "user", action: "lesson.review", detail: `${req.params.id} → ${status}` });
    return { ok: true };
  });
  app.get("/api/audit", async () => store.listAudit(null, 1000));

  app.get<{ Params: { id: string } }>("/api/artifacts/:id", async (req, reply) => {
    const a = store.getArtifact(req.params.id);
    if (!a) throw new NotFoundError("artifact not found");
    // storedPath comes from worker-reported metadata: only files inside the
    // artifacts directory (written by the upload endpoint) are ever served.
    const root = resolve(cfg.artifactsDir) + sep;
    const stored = a.storedPath ? resolve(a.storedPath) : null;
    if (!stored || !stored.startsWith(root) || !existsSync(stored)) {
      return reply.code(404).send({ error: "artifact is stored on the worker only", workerId: a.workerId, workerPath: a.workerPath });
    }
    // The MIME type is derived from the extension (never taken from the worker); no HTML/SVG/JS is rendered inline.
    const ext = extname(stored).toLowerCase();
    const SAFE: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".json": "application/json", ".md": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8" };
    const type = SAFE[ext] ?? "application/octet-stream";
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    if (!type.startsWith("image/")) reply.header("Content-Disposition", `attachment; filename="${basename(stored).replace(/"/g, "")}"`);
    return reply.type(type).send(readFileSync(stored));
  });

  // ---------------------------------------------------------------- studio settings
  const settingsView = () => ({
    projectsDir,
    active: projectsDirActive,
    projectsDirFromEnv: Boolean(process.env.STUDIO_PROJECTS_DIR),
  });
  app.get("/api/settings", async () => settingsView());
  app.patch("/api/settings", async (req, reply) => {
    const body = z.object({ projectsDir: z.string().min(1).max(1000) }).strict().parse(req.body);
    let dir: string;
    try {
      dir = resolveFolderInput(body.projectsDir);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    // The projects root may contain studio folders (each project folder is checked on its own), never lie inside one.
    for (const r of reservedDirs) {
      if (isInsidePathReal(dir, r)) return reply.code(400).send({ error: `projectsDir must not be inside the studio folder ${r}` });
    }
    const owner = store.listProjects().find((p) => p.status !== "cancelled" && [p.sourcePath, p.repoPath].some((x) => x && isAbsolute(x) && isInsidePath(dir, x)));
    if (owner) return reply.code(400).send({ error: `projectsDir must not be inside the folder of project "${owner.name}"` });
    try {
      mkdirSync(dir, { recursive: true });
    } catch (e) {
      return reply.code(400).send({ error: `cannot create ${dir}: ${(e as Error).message}` });
    }
    if (opts.persistSettings !== false) updateConfigFile({ projectsDir: dir }, cfg.home);
    projectsDir = dir;
    projectsDirActive = true;
    store.audit({ actor: "admin", action: "settings.update", detail: `projectsDir=${dir}` });
    return settingsView();
  });

  // ---------------------------------------------------------------- MCP servers (registry in $STUDIO_HOME/mcp.json)
  const mcpList = () => loadMcpServers(cfg.home);
  /** Same protected roots the workers use, so validation and the connection test see them too. */
  const protectProjects = () =>
    addProtectedRoots([projectsDir, cfg.workspacesDir, ...store.listProjects().flatMap((p) => [p.sourcePath, p.repoPath])]);
  const mcpName = (req: FastifyRequest) => (req.params as { name: string }).name;
  app.get("/api/mcp", async () => mcpList().map(maskMcpServer));
  // Import from VS Code / Cursor / Claude Code / Claude Desktop / Codex: names and shapes only, never values.
  app.get("/api/mcp/discover", async () => {
    const have = mcpList();
    return discoverMcpServers().map(({ server, ...c }) => ({
      ...c,
      alreadyAdded: have.some((m) => m.name === c.name || (m.transport === server.transport && m.command === server.command && JSON.stringify(m.args) === JSON.stringify(server.args) && m.url === server.url)),
    }));
  });
  app.post("/api/mcp/import", async (req) => {
    const { ids } = z.object({ ids: z.array(z.string()).max(100) }).strict().parse(req.body);
    const list = mcpList();
    const imported: string[] = [];
    for (const c of discoverMcpServers().filter((x) => ids.includes(x.id))) {
      let name = c.name;
      for (let n = 2; list.some((m) => m.name === name); n++) name = `${c.name.slice(0, 39 - String(n).length)}-${n}`;
      const note = c.missingValues.length ? `fill in: ${c.missingValues.join(", ")}; ` : "";
      const entry = McpServer.safeParse({ ...c.server, name, enabled: false, description: `${note}imported from ${c.sourceLabel}`.slice(0, 500) });
      if (!entry.success) continue; // never write an entry that would make the registry unreadable
      list.push(entry.data);
      imported.push(name);
    }
    saveMcpServers(cfg.home, list.sort((a, b) => a.name.localeCompare(b.name)));
    if (imported.length) store.audit({ actor: "admin", action: "mcp.import", detail: imported.join(", ") });
    return { imported };
  });
  app.put("/api/mcp/:name", async (req, reply) => {
    const name = mcpName(req);
    const create = (req.query as Record<string, string> | undefined)?.create === "1";
    const list = mcpList();
    const prev = list.find((m) => m.name === name);
    if (create && prev) return reply.code(409).send({ error: `an MCP server named ${name} already exists; edit it instead` });
    const parsed = McpServer.safeParse({ ...(req.body as object), name });
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    protectProjects();
    const problems = parsed.data.allowRead.map(readableGrantProblem).filter(Boolean);
    if (problems.length) return reply.code(400).send({ error: `extra readable folders: ${problems.join("; ")}` });
    let next: McpServer;
    try {
      next = mergeMcpSecrets(parsed.data, prev);
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
    // Editing never connects a server; changing what gets launched disconnects it (test it again first).
    const relaunch = prev ? mcpLaunchChanged(prev, next) : true;
    next = { ...next, enabled: prev && !relaunch ? prev.enabled : false };
    saveMcpServers(cfg.home, [...list.filter((m) => m.name !== name), next].sort((a, b) => a.name.localeCompare(b.name)));
    const shown = maskMcpServer(next);
    store.audit({ actor: "admin", action: prev ? "mcp.update" : "mcp.add", detail: `${name} (${next.transport}: ${next.transport === "stdio" ? next.command : shown.url}, sandbox=${next.sandbox}${prev?.enabled && relaunch ? ", disconnected because the launch changed" : ""})` });
    return { ...shown, disconnectedByEdit: Boolean(prev?.enabled && relaunch) };
  });
  app.post("/api/mcp/:name/connection", async (req, reply) => {
    const name = mcpName(req);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    const list = mcpList();
    const m = list.find((x) => x.name === name);
    if (!m) return reply.code(404).send({ error: `unknown MCP server ${name}` });
    m.enabled = enabled;
    saveMcpServers(cfg.home, list);
    store.audit({ actor: "admin", action: enabled ? "mcp.connect" : "mcp.disconnect", detail: name });
    return maskMcpServer(m);
  });
  app.delete("/api/mcp/:name", async (req, reply) => {
    const name = mcpName(req);
    const list = mcpList();
    if (!list.some((m) => m.name === name)) return reply.code(404).send({ error: `unknown MCP server ${name}` });
    saveMcpServers(cfg.home, list.filter((m) => m.name !== name));
    store.audit({ actor: "admin", action: "mcp.delete", detail: name });
    return { deleted: name };
  });
  app.post("/api/mcp/:name/test", async (req, reply) => {
    const m = mcpList().find((x) => x.name === mcpName(req));
    if (!m) return reply.code(404).send({ error: "unknown MCP server" });
    protectProjects();
    const dir = mkdtempSync(join(tmpdir(), "aicrew-mcp-test-"));
    try {
      const r = await probeMcpServer(m, dir);
      return { ...r, error: r.error ? redact(r.error) : undefined };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const started = Date.now();
  let lastCpu = process.cpuUsage();
  let lastCpuAt = Date.now();
  app.get("/api/system", async () => {
    const cpu = process.cpuUsage(lastCpu);
    const elapsed = (Date.now() - lastCpuAt) * 1000;
    lastCpu = process.cpuUsage();
    lastCpuAt = Date.now();
    const mem = process.memoryUsage();
    return {
      uptimeSec: Math.round((Date.now() - started) / 1000),
      rssMB: Math.round(mem.rss / 1024 / 1024),
      heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
      cpuPercentSinceLastCall: elapsed > 0 ? Math.round(((cpu.user + cpu.system) / elapsed) * 1000) / 10 : 0,
      dbSizeMB: existsSync(cfg.dbPath) ? Math.round((statSync(cfg.dbPath).size / 1024 / 1024) * 10) / 10 : 0,
      sandbox: sandboxSupport(),
      bind: `${cfg.host}:${cfg.port}`,
      tls: Boolean(cfg.tls),
      catalogErrors: catalog.errors,
    };
  });

  // ---------------------------------------------------------------- worker protocol
  const workerId = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const id = req.headers["x-worker-id"];
    if (typeof id !== "string" || !id) {
      reply.code(400).send({ error: "x-worker-id header required" });
      return null;
    }
    return id;
  };
  app.post("/api/worker/register", async (req) => {
    const reg = WorkerRegistration.parse(req.body);
    const w = orchestrator.registerWorker(reg);
    return { ok: true, worker: w, leaseTtlMs: orchestrator.leaseTtlMs };
  });
  app.post("/api/worker/heartbeat", async (req, reply) => {
    const id = workerId(req, reply);
    if (!id) return;
    const hb = Heartbeat.parse(req.body);
    if (hb.workerId !== id) return reply.code(403).send({ error: "worker id mismatch" });
    return orchestrator.heartbeat(hb);
  });
  app.post("/api/worker/lease", async (req, reply) => {
    const id = workerId(req, reply);
    if (!id) return;
    const { slots, waitMs } = SlotsBody.parse(req.body);
    const end = Date.now() + waitMs;
    // Note: req.raw.destroyed is already true once a POST body was consumed
    // (IncomingMessage auto-destroy), so watch the response/socket instead.
    let gone = false;
    reply.raw.once("close", () => (gone = true));
    for (;;) {
      const tasks = gone ? [] : orchestrator.lease(id, slots);
      if (tasks.length || gone || Date.now() >= end) {
        // The effective limits (dashboard changes included): the worker sizes its next request with them.
        const w = store.getWorker(id);
        return { tasks, limits: w ? { maxConcurrent: w.maxConcurrent, lightSlots: w.lightSlots } : null };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  });
  app.post<{ Params: { id: string } }>("/api/worker/executions/:id/logs", async (req) => {
    const body = LogChunk.parse(req.body);
    return { ok: orchestrator.appendLogs(req.params.id, body.leaseToken, body.entries) };
  });
  app.post<{ Params: { id: string } }>("/api/worker/executions/:id/complete", async (req) => {
    const body = ExecutionCompletion.parse(req.body);
    return orchestrator.complete(req.params.id, body);
  });
  app.post<{ Params: { id: string } }>("/api/worker/executions/:id/artifacts", async (req, reply) => {
    const body = z
      .object({ leaseToken: z.string(), name: z.string().max(200), kind: z.string(), mimeType: z.string().nullable(), contentBase64: z.string().max(12 * 1024 * 1024) })
      .parse(req.body);
    const ex = store.getExecution(req.params.id);
    const task = ex ? store.getTask(ex.taskId) : undefined;
    if (!ex || !task || task.leaseToken !== body.leaseToken) return reply.code(403).send({ error: "invalid lease" });
    const dir = join(cfg.artifactsDir, ex.projectId, ex.id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${newId("a").slice(2, 10)}-${basename(body.name).replace(/[^A-Za-z0-9._-]/g, "_")}`);
    if (!resolve(file).startsWith(resolve(cfg.artifactsDir))) return reply.code(400).send({ error: "bad name" });
    writeFileSync(file, Buffer.from(body.contentBase64, "base64"));
    return { storedPath: file };
  });

  /** An image of a user input, for the worker whose agent should see it (only inputs of the leased task's project). */
  app.post<{ Params: { id: string } }>("/api/worker/executions/:id/input-image", async (req, reply) => {
    const body = z.object({ leaseToken: z.string(), seq: z.number().int(), name: z.string().max(200) }).parse(req.body);
    const ex = store.getExecution(req.params.id);
    const task = ex ? store.getTask(ex.taskId) : undefined;
    if (!ex || !task || task.leaseToken !== body.leaseToken) return reply.code(403).send({ error: "invalid lease" });
    const image = orchestrator.inputImage(ex.projectId, body.seq, body.name);
    if (!image) throw new NotFoundError("image not found");
    return { contentBase64: image.toString("base64") };
  });

  // ---------------------------------------------------------------- static dashboard
  const dashboardDir = opts.dashboardDir ?? join(cfg.repoRoot, "apps", "dashboard", "dist");
  if (existsSync(join(dashboardDir, "index.html"))) {
    // wildcard: files are resolved per request, so a dashboard rebuild needs no server restart.
    await app.register(fastifyStatic, { root: dashboardDir, wildcard: true });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: "not found" });
      return reply.type("text/html").send(readFileSync(join(dashboardDir, "index.html")));
    });
  } else {
    app.get("/", async (_req, reply) =>
      reply.type("text/html").send("<h1>AICrew Studio</h1><p>Dashboard not built. Run <code>pnpm build</code> or use <code>pnpm dev</code>.</p>"),
    );
  }

  // ---------------------------------------------------------------- engine loop
  orchestrator.recover();
  const tick = setInterval(() => {
    try {
      orchestrator.tick();
    } catch (e) {
      app.log.error(e, "tick failed");
    }
  }, opts.tickMs ?? 3000);
  const prune = setInterval(() => store.pruneLogs(), 3_600_000);

  let url = `http://${cfg.host}:${cfg.port}`;
  if (opts.listen !== false) {
    url = await app.listen({ host: cfg.host, port: cfg.port });
    if (cfg.host !== "127.0.0.1" && cfg.host !== "localhost" && !cfg.tls) {
      app.log.warn("Control plane is listening on a non-loopback address without TLS. Use it only over a private encrypted network (Tailscale/WireGuard).");
    }
  }
  return {
    app,
    store,
    orchestrator,
    url,
    close: async () => {
      clearInterval(tick);
      clearInterval(prune);
      clearInterval(flush);
      await app.close();
      store.close();
    },
  };
}

function progressOf(phase: string, status: string, done: number, total: number): number {
  if (status === "completed") return 1;
  const base: Record<string, number> = { REQUIREMENTS: 0.03, ARCHITECTURE: 0.08, PLANNING: 0.12, IMPLEMENTATION: 0.15, QUALITY: 0.7, REPAIR: 0.72, ACCEPTANCE: 0.88, DELIVERY: 0.95, DONE: 1 };
  const b = base[phase] ?? 0;
  if (phase === "IMPLEMENTATION" && total > 0) return Math.round((b + 0.55 * (done / total)) * 100) / 100;
  return b;
}
