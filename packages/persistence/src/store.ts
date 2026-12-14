import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  newId,
  now,
  redact,
  safeJsonParse,
  type GateResult,
  type Phase,
  type ProjectInputRecord,
  type ProjectSettings,
  type ProjectStatus,
  type ProviderStatus,
  type TaskStatus,
  type TaskType,
  type WorkerResources,
} from "@aicrew/shared";
import { MIGRATIONS } from "./migrations.ts";

// ---------------------------------------------------------------------------
// Row types (camelCase domain objects)
// ---------------------------------------------------------------------------

export interface ProjectCounters {
  qualityCycles?: number;
  acceptanceCycles?: number;
  replans?: number;
  fingerprints?: Record<string, number>;
  /** Cycle numbers at the last resume from BLOCKED: budgets count from here. */
  qualityBase?: number;
  acceptanceBase?: number;
  /** Time delivery started waiting for the user's approval (settings.deliveryRequiresApproval). */
  awaitingDeliveryApproval?: number;
  /** Time the user approved delivery. */
  deliveryApprovedAt?: number;
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  assignment: string;
  description: string | null;
  status: ProjectStatus;
  phase: Phase;
  settings: ProjectSettings;
  repoOrigin: "new" | "imported" | "cloned";
  sourcePath: string | null;
  repositoryUrl: string | null;
  repoPath: string | null;
  homeWorkerId: string | null;
  adapter: string | null;
  commands: Record<string, string | null>;
  counters: ProjectCounters;
  blocker: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface Task {
  id: string;
  projectId: string;
  key: string;
  type: TaskType;
  title: string;
  description: string;
  role: string | null;
  status: TaskStatus;
  priority: number;
  acceptanceCriteria: string[];
  dependencies: string[];
  requiredCaps: string[];
  preferredProvider: string | null;
  complexity: "light" | "standard" | "complex";
  skills: string[];
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  validation: Record<string, unknown> | null;
  branch: string | null;
  baseBranch: string | null;
  workspace: string | null;
  parentTaskId: string | null;
  cycle: number;
  attempts: number;
  infraInterruptions: number;
  reviewCycles: number;
  maxAttempts: number;
  lastProvider: string | null;
  lastFingerprint: string | null;
  blockedReason: string | null;
  notBefore: number;
  leaseWorkerId: string | null;
  leaseExecutionId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  commitSha: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface Execution {
  id: string;
  taskId: string;
  projectId: string;
  workerId: string;
  provider: string | null;
  model: string | null;
  role: string | null;
  taskType: string;
  attempt: number;
  status: "running" | "succeeded" | "failed" | "cancelled" | "lost";
  failureClass: string | null;
  fingerprint: string | null;
  error: string | null;
  summary: string | null;
  sessionId: string | null;
  usage: Record<string, number> | null;
  queuedAt: number;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
}

export interface Worker {
  id: string;
  name: string | null;
  platform: string;
  architecture: string;
  memoryGb: number;
  capabilities: string[];
  providers: ProviderStatus[];
  maxConcurrent: number;
  configuredMax: number | null;
  /** Light slots on top of maxConcurrent (input triage, replans); 0 disables. */
  lightSlots: number;
  /** Light slots set from the dashboard/API; wins over the worker's own config on re-registration. */
  configuredLight: number | null;
  workspacesDir: string;
  priority: number;
  schedule: Array<{ days: number[]; from: string; to: string }>;
  status: "online" | "offline" | "draining";
  draining: boolean;
  resources: WorkerResources | null;
  version: string | null;
  registeredAt: number;
  lastHeartbeat: number;
}

export interface StudioEvent {
  id: number;
  projectId: string | null;
  taskId: string | null;
  ts: number;
  type: string;
  level: "info" | "warn" | "error" | "decision" | "success";
  message: string;
  data: Record<string, unknown> | null;
}

export interface FindingRow {
  id: string;
  projectId: string;
  taskId: string | null;
  source: string;
  severity: string;
  file: string | null;
  line: number | null;
  title: string;
  description: string;
  evidence: string;
  suggestion: string;
  blocking: boolean;
  status: "open" | "resolved" | "superseded";
  repairTaskId: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface GateRow extends GateResult {
  id: number;
  projectId: string;
  taskId: string | null;
  cycle: number;
  createdAt: number;
}

export interface ArtifactRow {
  id: string;
  projectId: string;
  taskId: string | null;
  executionId: string | null;
  workerId: string | null;
  kind: string;
  name: string;
  workerPath: string;
  storedPath: string | null;
  sizeBytes: number | null;
  mimeType: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export interface CriterionRow {
  id: string;
  projectId: string;
  text: string;
  requirementIds: string[];
  verification: string;
  mandatory: boolean;
  status: "unverified" | "verified" | "failed";
  evidence: string | null;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function mapRow<T>(row: Row | undefined, json: string[] = [], bools: string[] = []): T | undefined {
  if (!row) return undefined;
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    const key = camel(k);
    if (json.includes(key)) out[key] = safeJsonParse(v as string | null, null);
    else if (bools.includes(key)) out[key] = Boolean(v);
    else out[key] = v;
  }
  return out as T;
}

const PROJECT_JSON = ["settings", "commands", "counters"];
const TASK_JSON = ["acceptanceCriteria", "dependencies", "requiredCaps", "skills", "input", "result", "validation"];
const EXEC_JSON = ["usage"];
const INPUT_JSON = ["attachments", "taskKeys"];
const WORKER_JSON = ["capabilities", "providers", "schedule", "resources"];

function toDb(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object") return JSON.stringify(value);
  return value as SQLInputValue;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export type EventListener = (e: { kind: string; projectId?: string | null; payload: unknown }) => void;

export class Store {
  readonly db: DatabaseSync;
  private listeners = new Set<EventListener>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  migrate(): number[] {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    const applied = new Set(
      (this.db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map((r) => r.id),
    );
    const ran: number[] = [];
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) continue;
      this.tx(() => {
        this.db.exec(m.sql);
        this.db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(m.id, m.name, now());
      });
      ran.push(m.id);
    }
    return ran;
  }

  /** Runs fn inside a transaction (re-entrant: nested calls join the outer transaction). */
  private depth = 0;
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
  }

  onChange(l: EventListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(kind: string, projectId: string | null | undefined, payload: unknown): void {
    for (const l of this.listeners) {
      try {
        l({ kind, projectId, payload });
      } catch {
        /* listener errors must not break persistence */
      }
    }
  }

  private insert(table: string, obj: Row): void {
    const keys = Object.keys(obj);
    const sql = `INSERT INTO ${table} (${keys.map(snake).join(",")}) VALUES (${keys.map(() => "?").join(",")})`;
    this.db.prepare(sql).run(...keys.map((k) => toDb(obj[k])));
  }

  private update(table: string, id: string, patch: Row, idCol = "id"): void {
    const keys = Object.keys(patch).filter((k) => patch[k] !== undefined);
    if (keys.length === 0) return;
    const sql = `UPDATE ${table} SET ${keys.map((k) => `${snake(k)} = ?`).join(", ")} WHERE ${idCol} = ?`;
    this.db.prepare(sql).run(...keys.map((k) => toDb(patch[k])), id);
  }

  // ----- projects ---------------------------------------------------------

  createProject(p: Omit<Project, "createdAt" | "updatedAt" | "completedAt">): Project {
    const t = now();
    this.insert("projects", { ...p, createdAt: t, updatedAt: t });
    const proj = this.getProject(p.id)!;
    this.emit("project", proj.id, proj);
    return proj;
  }

  getProject(id: string): Project | undefined {
    return mapRow<Project>(this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row, PROJECT_JSON);
  }

  listProjects(): Project[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as Row[]).map(
      (r) => mapRow<Project>(r, PROJECT_JSON)!,
    );
  }

  updateProject(id: string, patch: Partial<Project>): Project {
    this.update("projects", id, { ...patch, updatedAt: now() });
    const p = this.getProject(id)!;
    this.emit("project", id, p);
    return p;
  }

  deleteProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    this.emit("project-deleted", id, { id });
  }

  // ----- tasks ------------------------------------------------------------

  createTask(t: Partial<Task> & Pick<Task, "projectId" | "key" | "type" | "title">): Task {
    const ts = now();
    const task: Row = {
      id: t.id ?? newId("tsk"),
      status: "PENDING",
      priority: 50,
      description: "",
      acceptanceCriteria: [],
      dependencies: [],
      requiredCaps: [],
      skills: [],
      input: {},
      complexity: "standard",
      maxAttempts: 4,
      cycle: 0,
      ...t,
      createdAt: ts,
      updatedAt: ts,
    };
    this.insert("tasks", task);
    const created = this.getTask(task.id as string)!;
    this.emit("task", created.projectId, created);
    return created;
  }

  getTask(id: string): Task | undefined {
    return mapRow<Task>(this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row, TASK_JSON);
  }

  getTaskByKey(projectId: string, key: string): Task | undefined {
    return mapRow<Task>(
      this.db.prepare("SELECT * FROM tasks WHERE project_id = ? AND key = ?").get(projectId, key) as Row,
      TASK_JSON,
    );
  }

  listTasks(projectId: string): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at, key").all(projectId) as Row[]).map(
      (r) => mapRow<Task>(r, TASK_JSON)!,
    );
  }

  listTasksByStatus(statuses: TaskStatus[]): Task[] {
    const q = `SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY priority DESC, created_at`;
    return (this.db.prepare(q).all(...statuses) as Row[]).map((r) => mapRow<Task>(r, TASK_JSON)!);
  }

  listLeasedTasks(): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE lease_execution_id IS NOT NULL").all() as Row[]).map(
      (r) => mapRow<Task>(r, TASK_JSON)!,
    );
  }

  updateTask(id: string, patch: Partial<Task>): Task {
    this.update("tasks", id, { ...patch, updatedAt: now() });
    const t = this.getTask(id)!;
    this.emit("task", t.projectId, t);
    return t;
  }

  /** Compare-and-set on status: returns false when the task is no longer in `from`. */
  transitionTask(id: string, from: TaskStatus[], patch: Partial<Task>): boolean {
    const keys = Object.keys(patch).filter((k) => (patch as Row)[k] !== undefined);
    const sql = `UPDATE tasks SET ${[...keys.map((k) => `${snake(k)} = ?`), "updated_at = ?"].join(", ")} WHERE id = ? AND status IN (${from
      .map(() => "?")
      .join(",")})`;
    const res = this.db
      .prepare(sql)
      .run(...keys.map((k) => toDb((patch as Row)[k])), now(), id, ...from);
    if (Number(res.changes) > 0) {
      const t = this.getTask(id)!;
      this.emit("task", t.projectId, t);
      return true;
    }
    return false;
  }

  // ----- executions -------------------------------------------------------

  createExecution(e: Omit<Execution, "endedAt" | "durationMs" | "failureClass" | "fingerprint" | "error" | "summary" | "sessionId" | "usage">): Execution {
    this.insert("executions", e as unknown as Row);
    const x = this.getExecution(e.id)!;
    this.emit("execution", x.projectId, x);
    return x;
  }

  getExecution(id: string): Execution | undefined {
    return mapRow<Execution>(this.db.prepare("SELECT * FROM executions WHERE id = ?").get(id) as Row, EXEC_JSON);
  }

  updateExecution(id: string, patch: Partial<Execution>): Execution {
    this.update("executions", id, patch as Row);
    const x = this.getExecution(id)!;
    this.emit("execution", x.projectId, x);
    return x;
  }

  listExecutions(filter: { projectId?: string; taskId?: string; status?: string; limit?: number } = {}): Execution[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.projectId) (where.push("project_id = ?"), args.push(filter.projectId));
    if (filter.taskId) (where.push("task_id = ?"), args.push(filter.taskId));
    if (filter.status) (where.push("status = ?"), args.push(filter.status));
    const sql = `SELECT * FROM executions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY started_at DESC LIMIT ${filter.limit ?? 500}`;
    return (this.db.prepare(sql).all(...args) as Row[]).map((r) => mapRow<Execution>(r, EXEC_JSON)!);
  }

  appendLogs(executionId: string, entries: Array<{ ts: number; stream: string; text: string }>): void {
    const stmt = this.db.prepare("INSERT INTO execution_logs (execution_id, ts, stream, text) VALUES (?, ?, ?, ?)");
    this.tx(() => {
      for (const e of entries) stmt.run(executionId, e.ts, e.stream, redact(e.text).slice(0, 20_000));
    });
    const x = this.getExecution(executionId);
    this.emit("logs", x?.projectId, { executionId, entries: entries.map((e) => ({ ...e, text: redact(e.text) })) });
  }

  getLogs(executionId: string, afterId = 0, limit = 2000): Array<{ id: number; ts: number; stream: string; text: string }> {
    return this.db
      .prepare("SELECT id, ts, stream, text FROM execution_logs WHERE execution_id = ? AND id > ? ORDER BY id LIMIT ?")
      .all(executionId, afterId, limit) as Array<{ id: number; ts: number; stream: string; text: string }>;
  }

  /** Keeps the log table bounded: retains only the newest N lines per execution. */
  pruneLogs(maxPerExecution = 5000): void {
    this.db.exec(`DELETE FROM execution_logs WHERE id IN (
      SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY execution_id ORDER BY id DESC) rn FROM execution_logs) WHERE rn > ${maxPerExecution})`);
  }

  // ----- events -----------------------------------------------------------

  addEvent(e: { projectId?: string | null; taskId?: string | null; type: string; level?: StudioEvent["level"]; message: string; data?: unknown }): StudioEvent {
    const ts = now();
    const res = this.db
      .prepare("INSERT INTO events (project_id, task_id, ts, type, level, message, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(e.projectId ?? null, e.taskId ?? null, ts, e.type, e.level ?? "info", redact(e.message), toDb(e.data ?? null));
    const ev: StudioEvent = {
      id: Number(res.lastInsertRowid),
      projectId: e.projectId ?? null,
      taskId: e.taskId ?? null,
      ts,
      type: e.type,
      level: e.level ?? "info",
      message: redact(e.message),
      data: (e.data as Record<string, unknown>) ?? null,
    };
    this.emit("event", ev.projectId, ev);
    return ev;
  }

  listEvents(projectId: string | null, limit = 300, types?: string[]): StudioEvent[] {
    const where: string[] = [];
    const args: SQLInputValue[] = [];
    if (projectId) (where.push("project_id = ?"), args.push(projectId));
    if (types?.length) (where.push(`type IN (${types.map(() => "?").join(",")})`), args.push(...types));
    const rows = this.db
      .prepare(`SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ${limit}`)
      .all(...args) as Row[];
    return rows.map((r) => mapRow<StudioEvent>(r, ["data"])!);
  }

  // ----- workers ----------------------------------------------------------

  upsertWorker(w: Omit<Worker, "registeredAt" | "configuredMax" | "configuredLight"> & { registeredAt?: number }): Worker {
    const existing = this.getWorker(w.id);
    if (existing) {
      this.update("workers", w.id, { ...w, registeredAt: existing.registeredAt });
    } else {
      this.insert("workers", { ...w, registeredAt: w.registeredAt ?? now() });
    }
    const out = this.getWorker(w.id)!;
    this.emit("worker", null, out);
    return out;
  }

  getWorker(id: string): Worker | undefined {
    return mapRow<Worker>(this.db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as Row, WORKER_JSON, ["draining"]);
  }

  listWorkers(): Worker[] {
    return (this.db.prepare("SELECT * FROM workers ORDER BY priority DESC, id").all() as Row[]).map(
      (r) => mapRow<Worker>(r, WORKER_JSON, ["draining"])!,
    );
  }

  updateWorker(id: string, patch: Partial<Worker>): Worker {
    this.update("workers", id, patch as Row);
    const w = this.getWorker(id)!;
    this.emit("worker", null, w);
    return w;
  }

  // ----- provider state ---------------------------------------------------

  setProviderCooldown(workerId: string, providerId: string, until: number, error: string, failureClass: string): void {
    this.db
      .prepare(
        `INSERT INTO provider_state (worker_id, provider_id, cooldown_until, last_error, last_failure_class, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id, provider_id) DO UPDATE SET cooldown_until = excluded.cooldown_until, last_error = excluded.last_error, last_failure_class = excluded.last_failure_class, updated_at = excluded.updated_at`,
      )
      .run(workerId, providerId, until, redact(error).slice(0, 2000), failureClass, now());
    this.emit("provider", null, { workerId, providerId, until });
  }

  providerCooldowns(): Array<{ workerId: string; providerId: string; cooldownUntil: number; lastError: string | null; lastFailureClass: string | null }> {
    return (this.db.prepare("SELECT * FROM provider_state").all() as Row[]).map((r) => mapRow(r)!) as never;
  }

  /** Success statistics per provider and task type (used by provider routing). */
  providerStats(): Array<{ provider: string; taskType: string; total: number; succeeded: number; avgMs: number }> {
    return this.db
      .prepare(
        `SELECT provider, task_type AS taskType, COUNT(*) AS total,
                SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
                AVG(duration_ms) AS avgMs
         FROM executions WHERE provider IS NOT NULL AND status IN ('succeeded','failed') GROUP BY provider, task_type`,
      )
      .all() as never;
  }

  // ----- gates, findings, artifacts, criteria ------------------------------

  addGateResults(projectId: string, taskId: string | null, cycle: number, gates: GateResult[]): void {
    const stmt = this.db.prepare(
      "INSERT INTO gate_results (project_id, task_id, cycle, gate, status, summary, command, output, details, duration_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    );
    this.tx(() => {
      for (const g of gates)
        stmt.run(projectId, taskId, cycle, g.gate, g.status, redact(g.summary), g.command ?? null, g.output ? redact(g.output).slice(-30_000) : null, toDb(g.details ?? null), g.durationMs ?? null, now());
    });
    this.emit("gates", projectId, { cycle });
  }

  listGateResults(projectId: string): GateRow[] {
    return (this.db.prepare("SELECT * FROM gate_results WHERE project_id = ? ORDER BY id").all(projectId) as Row[]).map(
      (r) => mapRow<GateRow>(r, ["details"])!,
    );
  }

  /** Latest result per gate. */
  latestGates(projectId: string): GateRow[] {
    const all = this.listGateResults(projectId);
    const latest = new Map<string, GateRow>();
    for (const g of all) latest.set(g.gate, g);
    return [...latest.values()];
  }

  addFinding(f: Omit<FindingRow, "id" | "createdAt" | "resolvedAt" | "status" | "repairTaskId"> & { status?: FindingRow["status"] }): FindingRow {
    const row = { id: newId("fnd"), status: "open", repairTaskId: null, ...f, createdAt: now() };
    this.insert("findings", row as Row);
    this.emit("finding", f.projectId, row);
    return this.getFinding(row.id)!;
  }

  getFinding(id: string): FindingRow | undefined {
    return mapRow<FindingRow>(this.db.prepare("SELECT * FROM findings WHERE id = ?").get(id) as Row, [], ["blocking"]);
  }

  listFindings(projectId: string): FindingRow[] {
    return (this.db.prepare("SELECT * FROM findings WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map(
      (r) => mapRow<FindingRow>(r, [], ["blocking"])!,
    );
  }

  updateFinding(id: string, patch: Partial<FindingRow>): void {
    this.update("findings", id, patch as Row);
    const f = this.getFinding(id);
    if (f) this.emit("finding", f.projectId, f);
  }

  resolveFindingsForTask(taskId: string, source?: string): void {
    this.db
      .prepare(`UPDATE findings SET status = 'resolved', resolved_at = ? WHERE status = 'open' AND (task_id = ? OR repair_task_id = ?) ${source ? "AND source = ?" : ""}`)
      .run(...([now(), taskId, taskId, ...(source ? [source] : [])] as SQLInputValue[]));
  }

  addArtifact(a: Omit<ArtifactRow, "id" | "createdAt">): ArtifactRow {
    const row = { id: newId("art"), ...a, createdAt: now() };
    this.insert("artifacts", row as Row);
    this.emit("artifact", a.projectId, row);
    return row as ArtifactRow;
  }

  getArtifact(id: string): ArtifactRow | undefined {
    return mapRow<ArtifactRow>(this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Row, ["meta"]);
  }

  listArtifacts(projectId: string): ArtifactRow[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map(
      (r) => mapRow<ArtifactRow>(r, ["meta"])!,
    );
  }

  replaceCriteria(projectId: string, criteria: Array<Omit<CriterionRow, "projectId" | "updatedAt" | "status" | "evidence">>): void {
    this.tx(() => {
      this.db.prepare("DELETE FROM acceptance_criteria WHERE project_id = ?").run(projectId);
      for (const c of criteria) this.insert("acceptance_criteria", { ...c, projectId, status: "unverified", evidence: null, updatedAt: now() });
    });
    this.emit("criteria", projectId, {});
  }

  updateCriterion(projectId: string, id: string, status: CriterionRow["status"], evidence: string): void {
    this.db
      .prepare("UPDATE acceptance_criteria SET status = ?, evidence = ?, updated_at = ? WHERE project_id = ? AND id = ?")
      .run(status, redact(evidence).slice(0, 5000), now(), projectId, id);
    this.emit("criteria", projectId, {});
  }

  listCriteria(projectId: string): CriterionRow[] {
    return (this.db.prepare("SELECT * FROM acceptance_criteria WHERE project_id = ?").all(projectId) as Row[])
      .map((r) => mapRow<CriterionRow>(r, ["requirementIds"], ["mandatory"])!)
      .sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true })); // AC2 before AC10
  }

  // ----- memory docs ------------------------------------------------------

  putDoc(projectId: string, path: string, content: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_docs (project_id, path, content, version, updated_at) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, version = memory_docs.version + 1, updated_at = excluded.updated_at`,
      )
      .run(projectId, path, content, now());
    this.emit("doc", projectId, { path });
  }

  getDoc(projectId: string, path: string): string | null {
    const r = this.db.prepare("SELECT content FROM memory_docs WHERE project_id = ? AND path = ?").get(projectId, path) as
      | { content: string }
      | undefined;
    return r?.content ?? null;
  }

  listDocs(projectId: string): Array<{ path: string; version: number; updatedAt: number; size: number }> {
    return this.db
      .prepare("SELECT path, version, updated_at AS updatedAt, LENGTH(content) AS size FROM memory_docs WHERE project_id = ? ORDER BY path")
      .all(projectId) as never;
  }

  // ----- user inputs ------------------------------------------------------

  /** Adds a user input with the next sequence number of its project. */
  createInput(i: Pick<ProjectInputRecord, "projectId" | "text"> & Partial<ProjectInputRecord>): ProjectInputRecord {
    const ts = now();
    const seq = ((this.db.prepare("SELECT MAX(seq) AS m FROM project_inputs WHERE project_id = ?").get(i.projectId) as { m: number | null }).m ?? 0) + 1;
    const row = { id: newId("inp"), seq, attachments: [], status: "pending", decision: null, summary: null, taskKeys: [], triageTaskId: null, question: null, error: null, ...i, createdAt: ts, updatedAt: ts };
    this.insert("project_inputs", row as Row);
    const created = this.getInput(row.id)!;
    this.emit("input", created.projectId, created);
    return created;
  }

  getInput(id: string): ProjectInputRecord | undefined {
    return mapRow<ProjectInputRecord>(this.db.prepare("SELECT * FROM project_inputs WHERE id = ?").get(id) as Row, INPUT_JSON);
  }

  listInputs(projectId: string): ProjectInputRecord[] {
    return (this.db.prepare("SELECT * FROM project_inputs WHERE project_id = ? ORDER BY seq").all(projectId) as Row[]).map((r) => mapRow<ProjectInputRecord>(r, INPUT_JSON)!);
  }

  updateInput(id: string, patch: Partial<ProjectInputRecord>): ProjectInputRecord {
    this.update("project_inputs", id, { ...patch, updatedAt: now() });
    const i = this.getInput(id)!;
    this.emit("input", i.projectId, i);
    return i;
  }

  // ----- acceptance criteria edits -------------------------------------------

  /** Adds or changes one project acceptance criterion; a changed text is verified again. */
  upsertCriterion(projectId: string, c: Omit<CriterionRow, "projectId" | "updatedAt" | "status" | "evidence">): void {
    this.db
      .prepare(
        `INSERT INTO acceptance_criteria (id, project_id, text, requirement_ids, verification, mandatory, status, evidence, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'unverified', NULL, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET text = excluded.text, verification = excluded.verification, mandatory = excluded.mandatory, status = 'unverified', evidence = NULL, updated_at = excluded.updated_at`,
      )
      .run(c.id, projectId, c.text, JSON.stringify(c.requirementIds), c.verification, c.mandatory ? 1 : 0, now());
    this.emit("criteria", projectId, {});
  }

  deleteCriterion(projectId: string, id: string): boolean {
    const r = this.db.prepare("DELETE FROM acceptance_criteria WHERE project_id = ? AND id = ?").run(projectId, id);
    this.emit("criteria", projectId, {});
    return Number(r.changes) > 0;
  }

  // ----- agent roles ------------------------------------------------------

  putRole(projectId: string, id: string, definition: unknown, source: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_roles (id, project_id, definition, source, version, created_at) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(project_id, id) DO UPDATE SET definition = excluded.definition, source = excluded.source, version = agent_roles.version + 1`,
      )
      .run(id, projectId, JSON.stringify(definition), source, now());
  }

  listRoles(projectId: string): Array<{ id: string; definition: Record<string, unknown>; source: string; version: number }> {
    return (this.db.prepare("SELECT * FROM agent_roles WHERE project_id = ?").all(projectId) as Row[]).map(
      (r) => mapRow(r, ["definition"])!,
    ) as never;
  }

  // ----- audit, lessons ---------------------------------------------------

  audit(a: { workerId?: string | null; projectId?: string | null; executionId?: string | null; actor: string; action: string; detail: string; outcome?: string | null }): void {
    this.db
      .prepare("INSERT INTO audit_log (ts, worker_id, project_id, execution_id, actor, action, detail, outcome) VALUES (?,?,?,?,?,?,?,?)")
      .run(now(), a.workerId ?? null, a.projectId ?? null, a.executionId ?? null, a.actor, a.action, redact(a.detail).slice(0, 4000), a.outcome ?? null);
  }

  listAudit(projectId: string | null, limit = 500): Array<Record<string, unknown>> {
    return (projectId
      ? this.db.prepare("SELECT * FROM audit_log WHERE project_id = ? ORDER BY id DESC LIMIT ?").all(projectId, limit)
      : this.db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit)) as Array<Record<string, unknown>>;
  }

  addLesson(projectId: string | null, category: string, text: string): void {
    this.insert("lessons", { id: newId("les"), projectId, category, text, status: "proposed", createdAt: now() });
  }

  listLessons(limit = 200): Array<{ id: string; projectId: string | null; category: string; text: string; status: string; createdAt: number }> {
    return (this.db.prepare("SELECT * FROM lessons ORDER BY created_at DESC LIMIT ?").all(limit) as Row[]).map((r) => mapRow(r)!) as never;
  }

  updateLesson(id: string, status: string): void {
    this.db.prepare("UPDATE lessons SET status = ? WHERE id = ?").run(status, id);
  }

  // ----- metrics ----------------------------------------------------------

  metrics(): Record<string, unknown> {
    const one = (sql: string, ...a: SQLInputValue[]) => this.db.prepare(sql).get(...a) as Row;
    const all = (sql: string, ...a: SQLInputValue[]) => this.db.prepare(sql).all(...a) as Row[];
    return {
      executions: one(
        `SELECT COUNT(*) total, SUM(status='succeeded') succeeded, SUM(status='failed') failed, SUM(status='lost') lost, SUM(status='running') running, AVG(duration_ms) avgDurationMs FROM executions`,
      ),
      byProvider: all(
        `SELECT provider, COUNT(*) total, SUM(status='succeeded') succeeded, SUM(status='failed') failed, AVG(duration_ms) avgDurationMs,
                SUM(json_extract(usage,'$.inputTokens')) inputTokens, SUM(json_extract(usage,'$.outputTokens')) outputTokens
         FROM executions WHERE provider IS NOT NULL GROUP BY provider`,
      ),
      byRole: all(
        `SELECT COALESCE(role, task_type) role, COUNT(*) total, SUM(status='succeeded') succeeded, AVG(duration_ms) avgDurationMs FROM executions GROUP BY COALESCE(role, task_type)`,
      ),
      failureClasses: all(`SELECT failure_class failureClass, COUNT(*) n FROM executions WHERE failure_class IS NOT NULL GROUP BY failure_class`),
      queue: one(`SELECT AVG(started_at - queued_at) avgQueueMs FROM executions`),
      retries: one(`SELECT SUM(CASE WHEN attempts > 1 THEN attempts - 1 ELSE 0 END) retries, SUM(infra_interruptions) interruptions FROM tasks`),
      gateFailures: all(`SELECT gate, COUNT(*) n FROM gate_results WHERE status = 'failed' GROUP BY gate`),
      tasks: all(`SELECT status, COUNT(*) n FROM tasks GROUP BY status`),
    };
  }
}
