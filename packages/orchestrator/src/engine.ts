import {
  AcceptanceOutput,
  AddProjectInputRequest,
  AnalysisOutput,
  ArchitectureOutput,
  backoffMs,
  failureFingerprint,
  IGNORABLE_DIR_ENTRIES,
  isInsidePath,
  isInsidePathReal,
  pathsOverlap,
  ImplementationReport,
  InputTriageOutput,
  newId,
  newToken,
  NewProjectInput,
  normalizeCapabilities,
  outputJsonSchema,
  PlanOutput,
  ProjectSettings,
  RetrospectiveOutput,
  resolveFolderInput,
  ReviewOutput,
  slugify,
  truncateMiddle,
  VisualReviewOutput,
  type AgentDefinition,
  type ExecutionCompletion,
  NO_PROVIDER_SETTINGS,
  type GateResult,
  CLAUDE_RESUME_NOT_FOUND,
  DEFAULT_LIGHT_SLOTS,
  TASK_PRIORITY,
  TRANSIENT_ENVIRONMENT_FAILURE,
  clampTaskPriority,
  isImageAttachmentName,
  type GlobalProviderSettings,
  type Heartbeat,
  type LeasedTask,
  type OutputSchemaKey,
  type Phase,
  type PlannedTask,
  type ProjectInputRecord,
  type TaskStatus,
  type TaskType,
  type WorkerRegistration,
} from "@aicrew/shared";
import type { Execution, Project, Store, Task, Worker } from "@aicrew/persistence";
import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { selectSkills } from "@aicrew/skills-engine";
import type { Catalog } from "./catalog.ts";
import { ProjectMemory } from "./memory.ts";
import { effectiveProviderPrefs, routeProvider, routingContext } from "./routing.ts";
import { isEffectiveReplan, keptChain, keptOnReplan, keptTargetIds, selectInputImages, systemPrompt, taskPrompt } from "./prompts.ts";
import { compareLeaseRank, criticalPathWeights, RETRY_BACKOFF_CAP_SECONDS, RETRY_HOLD_WINDOW_MS } from "./scheduling.ts";
import { defaultOptionalGates, evaluateGates, repairRoleForGate } from "./gates.ts";
import { blockerReport, finalReport, renderAcceptance, renderRequirements } from "./reports.ts";

const CODE_TYPES: TaskType[] = ["implement", "repair", "conflict", "docs"];
const WORK_TYPES: TaskType[] = ["implement", "repair", "conflict", "docs", "review", "integrate"];
const ACTIVE: TaskStatus[] = ["READY", "QUEUED", "RUNNING", "RETRYING"];
const TERMINAL: TaskStatus[] = ["COMPLETED", "CANCELLED", "BLOCKED"];
const PROVIDER_FAILURES = new Set(["rate_limited", "provider_failure", "infrastructure_failure"]);
/** Failure classes whose retry keeps the long backoff (external outages may last minutes). */
const LONG_BACKOFF_CLASSES = new Set<string>(["dependency_failure", "unknown"]);
/** Task types a replan never replaces (project set-up and planning itself). */
const NOT_REPLACED: TaskType[] = ["bootstrap", "analysis", "architecture", "planning", "preview"];
/** While planning runs, only these statuses count as "live" and hold back other work of the project. */
const PLANNING_LIVE: TaskStatus[] = ["PENDING", "READY", "QUEUED", "RUNNING", "RETRYING"];
/** Task type of the triage of a user input ("Add input"). */
const TRIAGE: TaskType = "input-triage";
/** Verification and delivery work superseded when a finished (or verifying) project gets new work. */
const VERIFY: TaskType[] = ["quality", "security-review", "visual-review", "acceptance", "deliver", "retrospective"];
/**
 * Light tasks may use a worker's light slot (on top of its concurrency limit) and are leased before
 * other work. Only structured-mode agent tasks that run no project tooling and need no task worktree
 * (they run read-only in the integration checkout) and finish in minutes: the triage of a user input
 * and an effective replan (a plan already applied; requested by an input, the user or a recovery).
 * The initial planning, a "replan" before any plan was applied (it makes a full initial plan),
 * reviews (task worktree), code tasks and system tasks (builds, tests, merges) are heavy.
 * `projectTasks` are the tasks of the task's project.
 */
export function isLightTask(t: Task, projectTasks: Task[]): boolean {
  return t.type === TRIAGE || (t.type === "planning" && isEffectiveReplan(t, projectTasks));
}

const KNOWN_ADAPTERS = ["generic", "nodejs", "react", "react-native", "python", "dotnet", "unity", "unreal", "blender"];

const DEFAULT_ROLE: Partial<Record<TaskType, string>> = {
  analysis: "business-analyst",
  architecture: "software-architect",
  planning: "project-planner",
  "input-triage": "project-planner",
  review: "code-reviewer",
  "security-review": "security-engineer",
  "visual-review": "visual-qa",
  acceptance: "acceptance-reviewer",
  retrospective: "documentation-engineer",
  conflict: "integration-manager",
  docs: "documentation-engineer",
};

export interface OrchestratorOptions {
  store: Store;
  catalog: Catalog;
  dataDir: string;
  leaseTtlMs?: number;
  workerOfflineMs?: number;
  /** Root folder for new projects (each gets <root>/<slug>); read on every create so it can change at runtime. */
  projectsDir?: () => string | null;
  /** Studio folders (installation root, home, workspaces, data, artifacts) a project folder must never be inside of or contain. */
  reservedDirs?: string[];
  /** Names of the MCP servers currently connected (enabled) in the studio registry. */
  connectedMcp?: () => string[];
  /** Installation-wide provider overrides (read on every lease so changes apply without restart). */
  providerSettings?: () => GlobalProviderSettings;
  log?: (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;
}

export class Orchestrator {
  readonly store: Store;
  readonly catalog: Catalog;
  readonly memory: ProjectMemory;
  readonly leaseTtlMs: number;
  private workerOfflineMs: number;
  private projectsDir: () => string | null;
  private reservedDirs: string[];
  private connectedMcp: () => string[];
  private providerSettings: () => GlobalProviderSettings;
  /** Workers asked to re-detect their tools and providers (delivered with the next heartbeat). */
  private redetectRequests = new Set<string>();
  private log: NonNullable<OrchestratorOptions["log"]>;
  /** executionId -> reason; delivered to workers via heartbeat responses. */
  private cancelRequests = new Map<string, string>();
  private waitingNotified = new Map<string, number>();
  private notifyWindowMs = 0;
  private notifyPrunedAt = 0;

  constructor(opts: OrchestratorOptions) {
    this.store = opts.store;
    this.catalog = opts.catalog;
    this.memory = new ProjectMemory(opts.store, opts.dataDir);
    this.leaseTtlMs = opts.leaseTtlMs ?? 90_000;
    this.workerOfflineMs = opts.workerOfflineMs ?? 45_000;
    this.projectsDir = opts.projectsDir ?? (() => null);
    this.reservedDirs = (opts.reservedDirs ?? []).filter(Boolean).map((d) => resolve(d));
    this.connectedMcp = opts.connectedMcp ?? (() => []);
    this.providerSettings = opts.providerSettings ?? (() => NO_PROVIDER_SETTINGS);
    this.log = opts.log ?? (() => {});
  }

  // =========================================================================
  // Project lifecycle
  // =========================================================================

  createProject(raw: unknown): Project {
    const input = NewProjectInput.parse(raw);
    const workflowId = input.workflow ?? (this.catalog.workflows.has("standard") ? "standard" : null);
    const workflow = workflowId ? this.catalog.workflows.get(workflowId) : null;
    if (workflowId && !workflow) throw Object.assign(new Error(`unknown workflow profile: ${workflowId}`), { statusCode: 400 });
    // Workflow defaults < user settings (autonomy limits merged field by field).
    const wf = (workflow?.settings ?? {}) as Record<string, unknown>;
    const user = (input.settings ?? {}) as Record<string, unknown>;
    const settings = ProjectSettings.parse({
      ...wf,
      ...user,
      autonomy: { ...((wf.autonomy as object) ?? {}), ...((user.autonomy as object) ?? {}) },
    });
    const id = newId("prj");
    const origin = input.localPath?.trim() ? "imported" : input.repositoryUrl ? "cloned" : "new";
    const slug = slugify(input.name);
    // Imported folder: absolute (or ~/...) only, normalised like `directory`, never in a studio folder.
    const localPath = input.localPath?.trim() ? resolveFolderInput(input.localPath) : undefined;
    if (localPath) {
      const r = this.reservedOverlap(localPath);
      if (r) throw Object.assign(new Error(`localPath must not be inside or contain the studio folder ${r}; projects always live outside the AICrew Studio folder and its data`), { statusCode: 400 });
    }
    const targetDir = origin === "new" ? this.newProjectDirectory(input.directory, slug || id.slice(4)) : null;
    const project = this.store.createProject({
      id,
      name: input.name,
      slug,
      assignment: input.assignment,
      description: input.assignment.split("\n")[0].slice(0, 240),
      status: "draft",
      phase: "REQUIREMENTS",
      settings,
      repoOrigin: origin,
      sourcePath: localPath ?? targetDir,
      repositoryUrl: input.repositoryUrl ?? null,
      repoPath: null,
      homeWorkerId: settings.homeWorkerId ?? null,
      adapter: settings.adapter ?? null,
      commands: settings.commands as Record<string, string | null>,
      counters: {},
      blocker: null,
    });
    this.memory.put(id, "requirements.md", `# Original assignment\n\n${input.assignment}\n`);
    for (const ref of input.references) {
      const safe = ref.name.replace(/[^A-Za-z0-9._-]/g, "_");
      this.memory.put(id, `references/${safe}`, ref.encoding === "base64" ? `[binary ${ref.mimeType ?? "file"} ${ref.content.length} base64 chars]` : ref.content);
      if (ref.encoding === "base64") this.store.putDoc(id, `references-bin/${safe}`, ref.content);
    }
    this.memory.put(id, "known-issues.md", "# Known issues\n\n_None recorded yet._\n");
    if (workflow) this.memory.put(id, "workflow.md", `# Workflow profile: ${workflow.name}\n\n${workflow.description}\n\n${workflow.body}\n`);
    this.store.addEvent({ projectId: id, type: "project.created", message: `Project "${input.name}" created (${origin} repository${targetDir ? ` in ${targetDir}` : ""})` });
    if (input.autoStart) this.startProject(id);
    return this.store.getProject(id)!;
  }

  /** Connected MCP servers this project's agents get: all connected ones unless the project narrowed the list. */
  private mcpFor(p: Project): string[] {
    let connected: string[] = [];
    try {
      connected = this.connectedMcp();
    } catch (e) {
      this.log("warn", "cannot read the MCP registry", String(e));
    }
    const wanted = p.settings.mcpServers;
    return wanted ? connected.filter((n) => wanted.includes(n)) : connected;
  }

  /** The projects root and every other project's folders: hidden from this project's agents and commands. */
  private protectedPathsFor(projectId: string): string[] {
    const out = new Set<string>();
    const root = this.projectsDir();
    if (root) out.add(root);
    for (const o of this.store.listProjects()) {
      if (o.id === projectId) continue;
      for (const path of [o.sourcePath, o.repoPath]) if (path && isAbsolute(path)) out.add(path);
    }
    return [...out];
  }

  /** The first reserved studio folder `dir` is inside of or contains, if any. */
  private reservedOverlap(dir: string): string | null {
    return this.reservedDirs.find((r) => pathsOverlap(dir, r)) ?? null;
  }

  /**
   * Folder for a new project's repository: an explicit absolute `directory`, or <projectsDir>/<slug>
   * (suffixed -2, -3... when taken). Null keeps the legacy layout inside the worker's workspace.
   */
  private newProjectDirectory(directory: string | undefined, slug: string): string | null {
    const bad = (msg: string) => Object.assign(new Error(msg), { statusCode: 400 });
    const claimed = this.store
      .listProjects()
      .filter((p) => p.status !== "cancelled")
      .flatMap((p) => [p.sourcePath, p.repoPath])
      .filter((x): x is string => Boolean(x && isAbsolute(x)))
      .map((x) => resolve(x));
    const empty = (dir: string) => readdirSync(dir).filter((n) => !IGNORABLE_DIR_ENTRIES.has(n)).length === 0;
    const usable = (dir: string) => !claimed.includes(dir) && (!existsSync(dir) || (statSync(dir).isDirectory() && empty(dir)));
    if (directory?.trim()) {
      const dir = resolveFolderInput(directory);
      const r = this.reservedOverlap(dir);
      if (r) throw bad(`directory must not be inside or contain the studio folder ${r}`);
      for (const c of claimed) if (isInsidePath(dir, c) || isInsidePath(c, dir)) throw bad(`directory overlaps the folder of another project (${c})`);
      if (!usable(dir)) throw bad(`directory ${dir} already exists and is not empty; import it as an existing codebase instead`);
      return dir;
    }
    const root = this.projectsDir();
    if (!root) return null;
    // Same rule as the settings API: the projects root must not lie inside a studio folder; it may contain one.
    const reserved = this.reservedDirs.find((r) => isInsidePathReal(root, r));
    if (reserved) throw bad(`the projects folder ${root} must not be inside the studio folder ${reserved}; choose a projects folder outside it`);
    for (let n = 1; n < 1000; n++) {
      const dir = join(root, n === 1 ? slug : `${slug}-${n}`);
      if (this.reservedOverlap(dir)) continue; // e.g. <root>/<slug> would be (or contain) the studio installation folder
      if (usable(dir)) return dir;
    }
    throw bad(`no free folder for "${slug}" in ${root}`);
  }

  startProject(id: string): Project {
    const p = this.mustProject(id);
    if (p.status !== "draft") return p;
    this.store.tx(() => {
      this.store.updateProject(id, { status: "running", phase: "REQUIREMENTS" });
      const boot = this.addTask(p, { key: "bootstrap", type: "bootstrap", title: "Prepare repository and workspace", priority: 100 });
      this.addTask(p, {
        key: "analysis",
        type: "analysis",
        title: "Requirements analysis and product discovery",
        description: "Turn the assignment into requirements, acceptance criteria and a product specification.",
        dependencies: [boot.key],
        priority: 90,
        complexity: "complex",
      });
    });
    this.store.addEvent({ projectId: id, type: "project.started", level: "success", message: "Autonomous execution started" });
    this.advance(id);
    return this.store.getProject(id)!;
  }

  pauseProject(id: string): Project {
    const p = this.mustProject(id);
    if (p.status !== "running") return p;
    this.store.addEvent({ projectId: id, type: "project.paused", level: "warn", message: "Paused: no new tasks will start; running executions finish normally" });
    return this.store.updateProject(id, { status: "paused" });
  }

  resumeProject(id: string): Project {
    const p = this.mustProject(id);
    if (p.status === "paused") {
      this.store.updateProject(id, { status: "running" });
      this.store.addEvent({ projectId: id, type: "project.resumed", message: "Resumed" });
    } else if (p.status === "blocked") {
      // Retry after a blocker was addressed. Cycle numbers keep increasing (task keys
      // stay unique); the budgets restart from the current cycle via base offsets.
      const counters = {
        ...p.counters,
        qualityBase: p.counters.qualityCycles ?? 0,
        acceptanceBase: p.counters.acceptanceCycles ?? 0,
        fingerprints: {},
        // A resumed project goes through verification again: its next delivery needs a new approval.
        awaitingDeliveryApproval: 0,
        deliveryApprovedAt: 0,
      };
      // Verification phases are re-entered through REPAIR: once the re-queued work is
      // done, advance() starts a fresh quality cycle (and acceptance after it).
      const phase = ["QUALITY", "ACCEPTANCE", "DELIVERY"].includes(p.phase) ? "REPAIR" : p.phase;
      this.store.updateProject(id, { status: "running", blocker: null, phase, counters });
      for (const t of this.store.listTasks(id)) {
        if (t.status !== "BLOCKED") continue;
        if (phase === "REPAIR" && VERIFY.includes(t.type)) {
          // Superseded by the fresh verification cycle started after the repairs.
          this.store.updateTask(t.id, { status: "CANCELLED", blockedReason: `superseded on resume: ${t.blockedReason ?? ""}` });
          continue;
        }
        // PENDING, not READY: advance() promotes it only once its dependencies are satisfied.
        this.store.updateTask(t.id, {
          status: "PENDING",
          attempts: 0,
          reviewCycles: 0,
          blockedReason: null,
          notBefore: 0,
          lastFingerprint: null,
          ...(t.input.decisionNeeded ? { input: { ...t.input, decisionNeeded: null } } : {}),
        });
      }
      this.store.addEvent({ projectId: id, type: "project.retried", level: "decision", message: "Project resumed from blocked state; blocked tasks re-queued with fresh budgets" });
    }
    this.advance(id);
    return this.store.getProject(id)!;
  }

  /**
   * Approves a delivery that waits for the user (settings.deliveryRequiresApproval): a new delivery
   * task updates the main branch, then the project completes.
   */
  approveDelivery(id: string): Project {
    const p = this.mustProject(id);
    if (p.phase !== "DELIVERY" || !p.counters.awaitingDeliveryApproval || p.counters.deliveryApprovedAt) {
      throw Object.assign(new Error("This project is not waiting for delivery approval"), { statusCode: 409 });
    }
    const open = this.openQuestions(id);
    if (open.length) {
      throw Object.assign(new Error(`${open.map((i) => `User input #${i.seq} needs your decision: ${i.question ?? "(question)"}`).join(" | ")}. Answer it with Add input before approving delivery.`), { statusCode: 409 });
    }
    const held = this.store.listTasks(id).filter((t) => t.type === "deliver" && t.status === "COMPLETED").pop();
    this.store.updateProject(id, { counters: { ...p.counters, awaitingDeliveryApproval: 0, deliveryApprovedAt: Date.now() } });
    this.addTask(this.mustProject(id), {
      key: `${held?.key ?? "deliver"}-approved`,
      type: "deliver",
      title: "Approved delivery: update the main branch",
      priority: 95,
      cycle: held?.cycle ?? 0,
    });
    this.store.addEvent({ projectId: id, type: "delivery.approved", level: "decision", message: "Delivery approved by the user: the main branch will be updated" });
    this.advance(id);
    return this.store.getProject(id)!;
  }

  /** Edits a task's acceptance criteria (admin). Running tasks cannot be changed. */
  updateTaskCriteria(taskId: string, acceptanceCriteria: string[]): Task {
    const t = this.mustTask(taskId);
    if (t.leaseExecutionId || t.status === "RUNNING" || t.status === "QUEUED") throw Object.assign(new Error("A running task cannot be changed; pause or wait for it"), { statusCode: 409 });
    if (t.status === "COMPLETED" || t.status === "CANCELLED") throw Object.assign(new Error(`Task is ${t.status}`), { statusCode: 409 });
    const updated = this.store.updateTask(t.id, { acceptanceCriteria });
    // A review of this task that has not started yet checks against the new criteria too.
    for (const r of this.store.listTasks(t.projectId)) {
      if (r.type === "review" && r.input.targetTaskId === t.id && (r.status === "PENDING" || r.status === "READY")) this.store.updateTask(r.id, { acceptanceCriteria });
    }
    this.store.addEvent({ projectId: t.projectId, taskId: t.id, type: "task.updated", level: "decision", message: `${t.key}: acceptance criteria edited (${acceptanceCriteria.length})` });
    return updated;
  }

  /**
   * Changes the priority of an unfinished agent-planned (implement/docs) task (admin), clamped to the
   * band of agent-planned work. Follow-ups of the task that have not started yet (review, repair,
   * conflict, integration: target priority + offset) move by the same amount.
   */
  updateTaskPriority(taskId: string, priority: number): Task {
    const t = this.mustTask(taskId);
    this.assertPriorityEditable(t);
    const next = clampTaskPriority(priority);
    if (next === t.priority) return t;
    const updated = this.store.tx(() => this.setPlannedPriority(t, next));
    this.store.addEvent({ projectId: t.projectId, taskId: t.id, type: "task.updated", level: "decision", message: `${t.key}: priority ${t.priority} -> ${next}`, data: { from: t.priority, to: next } });
    return updated;
  }

  /** Throws (409) when the priority of the task cannot be changed: finished, or a system task with a fixed priority. */
  assertPriorityEditable(t: Task): void {
    if (t.status === "COMPLETED" || t.status === "CANCELLED") throw Object.assign(new Error(`Task is ${t.status}`), { statusCode: 409 });
    if (t.type !== "implement" && t.type !== "docs") throw Object.assign(new Error(`Only implement/docs task priorities can be changed (task type ${t.type} has a fixed priority)`), { statusCode: 409 });
  }

  /**
   * Sets an implement/docs task's priority and moves its follow-ups that have not started yet (review,
   * repair, conflict, integration; also BLOCKED ones, which run again after a resume) by the same delta.
   * Follow-ups are deliberately not clamped: they are system tasks whose priority is target + offset,
   * and clamping would collapse that offset and let fresh work overtake work in progress.
   */
  private setPlannedPriority(t: Task, next: number): Task {
    const delta = next - t.priority;
    const updated = this.store.updateTask(t.id, { priority: next });
    for (const f of this.store.listTasks(t.projectId)) {
      if (f.input.targetTaskId !== t.id || f.leaseExecutionId || !["PENDING", "READY", "RETRYING", "BLOCKED"].includes(f.status)) continue;
      this.store.updateTask(f.id, { priority: f.priority + delta });
    }
    return updated;
  }

  cancelProject(id: string): Project {
    this.mustProject(id);
    this.store.tx(() => {
      for (const t of this.store.listTasks(id)) {
        if (TERMINAL.includes(t.status)) continue;
        if (t.leaseExecutionId) this.cancelRequests.set(t.leaseExecutionId, "project cancelled");
        this.store.updateTask(t.id, { status: "CANCELLED", leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
      }
      this.store.updateProject(id, { status: "cancelled" });
    });
    this.store.addEvent({ projectId: id, type: "project.cancelled", level: "warn", message: "Project cancelled; running executions are being stopped" });
    return this.store.getProject(id)!;
  }

  replanProject(id: string, reason: string): Task {
    const p = this.mustProject(id);
    const n = (p.counters.replans ?? 0) + 1;
    // Any other unfinished plan (pending, retried, leased or blocked) is superseded: only one plan may ever apply.
    for (const old of this.store.listTasks(id)) {
      if (old.type === "planning" && old.status !== "COMPLETED" && old.status !== "CANCELLED") this.supersedePlanning(old, `replan-${n}`);
    }
    this.supersedeLiveTriage(id, `replan-${n}`);
    // Running work that this replan will replace is stopped now, freeing worker slots for the planner.
    // If the replan then ends blocked or cancelled, the project blocks with a reason (see advance()).
    const tasks = this.store.listTasks(id);
    if (tasks.some((x) => x.type === "planning" && x.status === "COMPLETED")) {
      const stopped = this.replaceable(tasks, null).filter((x) => x.leaseExecutionId);
      for (const x of stopped) this.cancelWithExecution(x, `replaced by replan-${n} (stopped when the replan was requested)`);
      if (stopped.length) this.store.addEvent({ projectId: id, type: "plan.replaced", level: "decision", message: `Replan requested: stopped ${stopped.length} running task(s) it will replace: ${truncateMiddle(stopped.map((x) => x.key).join(", "), 400)}` });
    }
    this.store.updateProject(id, { counters: { ...p.counters, replans: n }, phase: "PLANNING", status: p.status === "blocked" ? "running" : p.status, blocker: null });
    const t = this.addTask(p, {
      key: `replan-${n}`,
      type: "planning",
      title: `Replan (#${n})`,
      description: `Replace all unfinished work with a new plan (completed work stays). Reason: ${reason}`,
      priority: 95,
      complexity: "complex",
      role: "orchestrator",
      input: { replan: true, reason },
    });
    this.store.addEvent({ projectId: id, type: "project.replan", level: "decision", message: `Replanning: ${reason}` });
    this.advance(id);
    return t;
  }

  /** Unfinished tasks a replan cancels: everything except set-up/planning, the replan itself and kept (approved, merging) work. */
  private replaceable(tasks: Task[], replanTask: Task | null): Task[] {
    const kept = new Set(keptChain(tasks, replanTask).map((t) => t.id));
    return tasks.filter((t) => t.id !== replanTask?.id && !NOT_REPLACED.includes(t.type) && t.status !== "COMPLETED" && t.status !== "CANCELLED" && !kept.has(t.id));
  }

  /** Cancels a planning task replaced by a newer plan; a running execution is stopped and its result ignored. */
  private supersedePlanning(t: Task, byKey: string): void {
    this.cancelWithExecution(t, `superseded by ${byKey}`, { supersededBy: byKey });
    this.store.addEvent({ projectId: t.projectId, taskId: t.id, type: "task.cancelled", level: "decision", message: `${t.key} superseded by ${byKey}; its plan will not be applied` });
  }

  /** Cancels a task and stops its running execution (heartbeats tell the worker; a late completion is ignored). */
  private cancelWithExecution(t: Task, reason: string, input?: Record<string, unknown>): void {
    if (t.leaseExecutionId) {
      this.cancelRequests.set(t.leaseExecutionId, reason);
      const ex = this.store.getExecution(t.leaseExecutionId);
      if (ex && ex.status === "running") this.store.updateExecution(ex.id, { status: "cancelled", endedAt: Date.now(), error: reason });
    }
    this.store.updateTask(t.id, {
      status: "CANCELLED",
      blockedReason: `${reason}${t.blockedReason ? `: ${t.blockedReason}` : ""}`,
      leaseExecutionId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      leaseWorkerId: null,
      ...(input ? { input: { ...t.input, ...input } } : {}),
    });
  }

  /** A cancelled stale plan must not leave the project waiting in PLANNING with no planning task left. */
  private afterStalePlan(projectId: string): void {
    const p = this.mustProject(projectId);
    const tasks = this.store.listTasks(projectId);
    if (p.phase !== "PLANNING" || tasks.some((t) => t.type === "planning" && !TERMINAL.includes(t.status))) return;
    if (tasks.some((t) => (t.type === "implement" || t.type === "docs") && t.status !== "CANCELLED")) {
      this.store.updateProject(projectId, { phase: "IMPLEMENTATION" });
    } else {
      this.blockProject(projectId, "The planning result was stale and no other plan is pending; use Replan to create a new plan.");
    }
  }

  /** Why a planning result must not be applied (null = apply). Guards against two plans for one project. */
  private stalePlanReason(t: Task): string | null {
    if (t.input.supersededBy) return `superseded by ${String(t.input.supersededBy)}`;
    const tasks = this.store.listTasks(t.projectId);
    if (isEffectiveReplan(t, tasks)) return null;
    const planned = tasks.filter((x) => (x.type === "implement" || x.type === "docs") && x.status !== "CANCELLED");
    return planned.length ? `the project already has ${planned.length} planned task(s) from another plan` : null;
  }

  retryTask(taskId: string): Task {
    const t = this.mustTask(taskId);
    if (!["BLOCKED", "FAILED", "CANCELLED"].includes(t.status)) return t;
    if (t.type === "planning" && t.input.supersededBy) {
      // Its result would be ignored anyway (one plan per project): do not spend an agent session on it.
      throw Object.assign(new Error(`${t.key} was superseded by ${String(t.input.supersededBy)} and cannot be retried; use Replan instead`), { statusCode: 409 });
    }
    // A retried plan supersedes a triage in progress (one plan at a time; the plan takes its input into account).
    if (t.type === "planning") this.supersedeLiveTriage(t.projectId, t.key);
    if (t.type === TRIAGE) {
      const inp = this.store.getInput(String(t.input.inputId ?? ""));
      if (!inp || inp.status === "superseded" || inp.status === "applied") {
        throw Object.assign(new Error(`${t.key} belongs to an input that was ${inp ? inp.status : "removed"}; add a new input instead`), { statusCode: 409 });
      }
    }
    const p = this.mustProject(t.projectId);
    if (p.status === "blocked" || p.status === "cancelled") this.store.updateProject(p.id, { status: "running", blocker: null });
    const updated = this.store.updateTask(taskId, {
      status: "PENDING",
      attempts: 0,
      reviewCycles: 0,
      blockedReason: null,
      notBefore: 0,
      lastFingerprint: null,
      ...(t.input.decisionNeeded ? { input: { ...t.input, decisionNeeded: null } } : {}),
    });
    this.store.addEvent({ projectId: t.projectId, taskId, type: "task.retry", message: `Manual retry of ${t.key}` });
    this.advance(t.projectId);
    return updated;
  }

  cancelTask(taskId: string): Task {
    const t = this.mustTask(taskId);
    if (TERMINAL.includes(t.status)) return t;
    if (t.leaseExecutionId) this.cancelRequests.set(t.leaseExecutionId, "task cancelled");
    const u = this.store.updateTask(taskId, { status: "CANCELLED", leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null });
    this.store.addEvent({ projectId: t.projectId, taskId, type: "task.cancelled", level: "warn", message: `Task ${t.key} cancelled` });
    if (t.type === TRIAGE) {
      const inp = this.store.getInput(String(t.input.inputId ?? ""));
      if (inp && inp.status !== "superseded" && inp.status !== "applied") this.setInput(inp.id, { status: "failed", error: "triage cancelled by the user" });
    }
    this.advance(t.projectId);
    return u;
  }

  updateSettings(id: string, patch: Record<string, unknown>): Project {
    const p = this.mustProject(id);
    const settings = ProjectSettings.parse({ ...p.settings, ...patch, autonomy: { ...p.settings.autonomy, ...((patch.autonomy as object) ?? {}) } });
    this.store.addEvent({ projectId: id, type: "project.settings", message: "Project settings changed", data: patch });
    return this.store.updateProject(id, { settings });
  }

  // =========================================================================
  // User inputs ("Add input")
  // =========================================================================

  /**
   * Stores a user input for a project and lets the crew react without cancelling work: the input is
   * written to project memory at once (every later agent sees it), then triaged by an agent
   * (one triage at a time, never while planning runs). A finished project (or one waiting for
   * delivery approval) is reopened; a blocked one is resumed; a paused one triages after Resume.
   */
  addInput(projectId: string, raw: unknown): ProjectInputRecord {
    const req = AddProjectInputRequest.parse(raw);
    const p = this.mustProject(projectId);
    if (p.status === "cancelled") throw Object.assign(new Error("A cancelled project does not accept new inputs"), { statusCode: 400 });
    const rec = this.store.tx(() => {
      const created = this.store.createInput({ projectId, text: req.text });
      const attachments = req.attachments.map((a) => {
        const path = `inputs/input-${created.seq}/${a.name}`;
        if (a.encoding === "base64") {
          const bytes = Buffer.from(a.content, "base64");
          this.memory.putFile(projectId, path, bytes);
          return { name: a.name, size: bytes.length, path };
        }
        this.memory.put(projectId, path, a.content);
        return { name: a.name, size: Buffer.byteLength(a.content, "utf8"), path };
      });
      // A newer input answers (supersedes) an input whose triage waits for the user's decision.
      for (const old of this.store.listInputs(projectId)) {
        if (old.id === created.id || old.status !== "needs_decision") continue;
        this.store.updateInput(old.id, { status: "superseded", summary: `${old.summary ? `${old.summary} ` : ""}Superseded by user input #${created.seq}.` });
        const t = old.triageTaskId ? this.store.getTask(old.triageTaskId) : undefined;
        if (t && t.status !== "COMPLETED" && t.status !== "CANCELLED") {
          this.cancelWithExecution(t, `superseded by user input #${created.seq}`, { decisionNeeded: null });
        }
      }
      return this.store.updateInput(created.id, { attachments });
    });
    this.writeInputMemory(projectId);
    this.store.addEvent({
      projectId,
      type: "project.input.received",
      level: "decision",
      message: `User input #${rec.seq} received${rec.attachments.length ? ` with ${rec.attachments.length} attachment(s)` : ""}: ${truncateMiddle(rec.text.replace(/\s+/g, " "), 300)}`,
      data: { inputId: rec.id },
    });
    const awaiting = p.phase === "DELIVERY" && Boolean(p.counters.awaitingDeliveryApproval) && !p.counters.deliveryApprovedAt;
    if (p.status === "completed" || (p.status === "running" && awaiting)) {
      this.reopenProject(projectId, `user input #${rec.seq}`);
    } else if (p.status === "blocked") {
      // The input is the user's answer (e.g. to "Needs your decision"): continue like Resume.
      this.resumeProject(projectId);
    }
    this.advance(projectId);
    return this.store.getInput(rec.id)!;
  }

  listInputs(projectId: string): ProjectInputRecord[] {
    this.mustProject(projectId);
    return this.store.listInputs(projectId);
  }

  /** An image attached to a user input. Only names recorded with the input are looked up. */
  inputImage(projectId: string, seq: number, name: string): Buffer | null {
    const a = this.store.listInputs(projectId).find((i) => i.seq === seq)?.attachments.find((x) => x.name === name);
    return a && isImageAttachmentName(a.name) ? this.memory.getFile(projectId, a.path) : null;
  }

  /**
   * Reopens a finished project, or one in verification/delivery, for new work: back to IMPLEMENTATION,
   * open verification and delivery tasks are cancelled and the cycle budgets restart (like Resume),
   * so quality and acceptance run again and the next delivery needs a new approval.
   */
  private reopenProject(projectId: string, reason: string): void {
    const p = this.mustProject(projectId);
    // Only work that has not started is cancelled: a running delivery may already have updated main
    // on the worker, so it (like any running verification) finishes and its completion is recorded.
    // Running ones are marked: they are never retried or leased again (see staleVerifyReason).
    for (const t of this.store.listTasks(projectId)) {
      if (!VERIFY.includes(t.type) || TERMINAL.includes(t.status)) continue;
      if (!t.leaseExecutionId && t.status !== "QUEUED" && t.status !== "RUNNING") this.cancelWithExecution(t, `superseded: project reopened for ${reason}`);
      else this.store.updateTask(t.id, { input: { ...t.input, supersededByReopen: reason } });
    }
    const counters = {
      ...p.counters,
      qualityBase: p.counters.qualityCycles ?? 0,
      acceptanceBase: p.counters.acceptanceCycles ?? 0,
      fingerprints: {},
      awaitingDeliveryApproval: 0,
      deliveryApprovedAt: 0,
    };
    this.store.updateProject(projectId, { status: "running", phase: "IMPLEMENTATION", blocker: null, completedAt: null, counters });
    this.store.addEvent({ projectId, type: "project.reopened", level: "decision", message: `Project reopened for ${reason}: new work runs, then quality and acceptance run again (a new delivery approval is needed)` });
  }

  /** Updates an input and rewrites its memory documents (requirements.md section and inputs.md log). */
  private setInput(id: string, patch: Partial<ProjectInputRecord>): ProjectInputRecord {
    const i = this.store.updateInput(id, patch);
    this.writeInputMemory(i.projectId);
    return i;
  }

  /**
   * Mirrors all inputs into project memory: an "## User input <n> (<date>)" section per input appended
   * to requirements.md (after a marker, so a rewrite by the analysis keeps them) and the inputs.md log.
   */
  private writeInputMemory(projectId: string): void {
    const inputs = this.store.listInputs(projectId);
    if (!inputs.length) return;
    const attachmentsText = (i: ProjectInputRecord) =>
      i.attachments.length ? `\n\nAttachments (stored in project memory):\n${i.attachments.map((a) => `- \`${a.path}\` (${a.size} bytes)`).join("\n")}` : "";
    const sections = inputs.map((i) => `## User input ${i.seq} (${new Date(i.createdAt).toISOString()})\n\n${i.text}${attachmentsText(i)}\n`);
    const req = (this.memory.get(projectId, "requirements.md") ?? "").split(INPUTS_MARKER)[0].trimEnd();
    this.memory.put(
      projectId,
      "requirements.md",
      `${req}\n\n${INPUTS_MARKER}\n\n# User inputs added after the assignment\n\nNewer inputs take precedence over older text and the original assignment where they conflict.\n\n${sections.join("\n")}`,
    );
    const log = inputs.map((i) =>
      [
        `## User input ${i.seq} (${new Date(i.createdAt).toISOString()})`,
        "",
        `- Status: ${i.status}${i.decision ? `, decision: ${i.decision}` : ""}`,
        i.summary ? `- Outcome: ${i.summary}` : "",
        i.taskKeys.length ? `- Tasks: ${i.taskKeys.join(", ")}` : "",
        i.question ? `- Question for the user: ${i.question}` : "",
        i.error ? `- Error: ${i.error}` : "",
        "",
        i.text,
        attachmentsText(i),
        "",
      ]
        .filter((l, n, a) => l !== "" || (n > 0 && a[n - 1] !== ""))
        .join("\n"),
    );
    this.memory.put(projectId, "inputs.md", `# User inputs log\n\n${log.join("\n")}`);
  }

  /**
   * Starts the triage of the oldest pending input: one triage at a time per project, never while a
   * plan is being made, and only after a first plan was applied (before that, planning reads the inputs).
   */
  private scheduleTriage(p: Project): void {
    const tasks = this.store.listTasks(p.id);
    if (tasks.some((t) => t.type === TRIAGE && !TERMINAL.includes(t.status))) return;
    if (tasks.some((t) => t.type === "planning" && PLANNING_LIVE.includes(t.status))) return;
    if (!tasks.some((t) => t.type === "planning" && t.status === "COMPLETED")) return;
    const next = this.store.listInputs(p.id).find((i) => i.status === "pending");
    if (!next) return;
    const n = tasks.filter((t) => t.type === TRIAGE && t.input.inputId === next.id).length + 1;
    const t = this.addTask(p, {
      key: n === 1 ? `input-${next.seq}-triage` : `input-${next.seq}-triage-${n}`,
      type: TRIAGE,
      status: "READY",
      title: `Triage user input #${next.seq}`,
      description: `Decide how the crew reacts to user input #${next.seq} (shown under "User input to triage"), without cancelling work that is still valid.`,
      priority: 96,
      complexity: "complex",
      input: { inputId: next.id, inputSeq: next.seq },
    });
    this.setInput(next.id, { triageTaskId: t.id, status: "pending", error: null });
    this.store.addEvent({ projectId: p.id, taskId: t.id, type: "project.input.triage", message: `Triage of user input #${next.seq} scheduled (${t.key})` });
  }

  /** Applies a triage result. Invalid results throw (the agent retries with the error as feedback). */
  private applyTriage(p: Project, task: Task, out: InputTriageOutput, c: ExecutionCompletion): void {
    const input = this.store.getInput(String(task.input.inputId ?? ""));
    if (!input || input.status === "superseded") {
      this.completeTask(task, c, { skipped: input ? "input superseded" : "input not found", summary: out.summary });
      return;
    }
    const label = `User input #${input.seq}`;
    const triaged = () =>
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "project.input.triaged", level: "decision", message: `${label} triaged: ${out.decision} - ${truncateMiddle(out.summary, 300)}`, data: { inputId: input.id, decision: out.decision } });
    switch (out.decision) {
      case "needs_decision": {
        const q = out.question?.trim();
        if (!q) throw new Error("decision needs_decision requires a non-empty `question` for the user");
        triaged();
        this.store.updateTask(task.id, { result: { decision: out.decision, summary: out.summary, question: q } });
        this.blockTask(task, `Needs your decision: ${q}`);
        const blocked = this.mustTask(task.id);
        this.store.updateTask(blocked.id, { input: { ...blocked.input, decisionNeeded: q } });
        this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.decision_needed", level: "decision", message: `${label} needs your decision: ${truncateMiddle(q, 400)} (answer by adding another input)` });
        this.setInput(input.id, { status: "needs_decision", decision: "needs_decision", summary: out.summary, question: q, error: null });
        return;
      }
      case "replan": {
        triaged();
        this.completeTask(task, c, { decision: out.decision, summary: out.summary });
        const replan = this.replanProject(p.id, truncateMiddle(`${label}: ${input.text}`, 4000));
        this.setInput(input.id, { status: "applied", decision: "replan", summary: out.summary, taskKeys: [replan.key], question: null, error: null });
        this.store.addEvent({ projectId: p.id, taskId: task.id, type: "project.input.applied", level: "decision", message: `${label} applied: replanning (${replan.key})`, data: { inputId: input.id } });
        return;
      }
      case "no_change": {
        triaged();
        this.completeTask(task, c, { decision: out.decision, summary: out.summary });
        this.setInput(input.id, { status: "applied", decision: "no_change", summary: out.summary, question: null, error: null });
        this.store.addEvent({ projectId: p.id, taskId: task.id, type: "project.input.applied", message: `${label}: no change needed`, data: { inputId: input.id } });
        return;
      }
      case "add_tasks":
      case "update_criteria": {
        const newTasks = out.decision === "add_tasks" ? (out.tasks ?? []) : [];
        if (out.decision === "add_tasks" && newTasks.length === 0) throw new Error("decision add_tasks requires at least one task in `tasks`");
        const changes = out.criteria ?? { project: [], tasks: [] };
        if (out.decision === "update_criteria" && changes.project.length + changes.tasks.length === 0) throw new Error("decision update_criteria requires at least one change in `criteria`");
        const existing = this.store.listTasks(p.id);
        // Invalid keys/dependencies throw: the agent retries with the error as feedback.
        const v = newTasks.length ? validateAddedTasks(existing, newTasks) : null;
        if (newTasks.length) {
          const open = existing.filter((t) => (t.type === "implement" || t.type === "docs") && t.status !== "COMPLETED" && t.status !== "CANCELLED").length;
          const max = p.settings.autonomy.maxTasks;
          if (open + newTasks.length > max) {
            const msg = `Adding ${newTasks.length} task(s) would exceed the project's task limit (maxTasks ${max}; ${open} unfinished task(s) already planned). Raise "Max tasks" in the project settings, then add the input again.`;
            this.store.updateTask(task.id, { result: { decision: out.decision, summary: out.summary } });
            this.blockTask(task, msg);
            this.store.addEvent({ projectId: p.id, taskId: task.id, type: "project.input.failed", level: "error", message: `${label} not applied: ${msg}`, data: { inputId: input.id } });
            return;
          }
        }
        triaged();
        let created: Task[] = [];
        let notes: string[] = [];
        this.store.tx(() => {
          const reopen = ["QUALITY", "ACCEPTANCE", "DELIVERY", "DONE"].includes(p.phase) || p.status === "completed";
          if (reopen) this.reopenProject(p.id, label);
          if (v) {
            if (v.droppedDeps.length) {
              this.store.addEvent({ projectId: p.id, taskId: task.id, type: "plan.dependency", level: "warn", message: `Ignored dependencies on unknown task keys: ${truncateMiddle(v.droppedDeps.join(", "), 400)}` });
            }
            this.normalizeCaps(p.id, task, newTasks.flatMap((t) => t.requiredCapabilities));
            const projectCaps = this.projectCaps(p.id);
            // Added tasks implement an explicit user request: never scheduled behind the planned work.
            const floor = userRequestPriorityFloor(existing);
            const lifted = newTasks.filter((t) => clampTaskPriority(t.priority) < floor).map((t) => `${v.keyMap.get(t.key)} ${t.priority} -> ${floor}`);
            if (lifted.length) {
              this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.priority", message: `${label}: priority raised to the user-request floor ${floor}: ${truncateMiddle(lifted.join(", "), 400)}`, data: { floor } });
            }
            created = newTasks.map((t) =>
              this.addPlannedTask(p, { ...t, priority: Math.max(floor, clampTaskPriority(t.priority)) }, v.keyMap.get(t.key)!, v.deps.get(v.keyMap.get(t.key)!) ?? [], projectCaps),
            );
            // A low-priority prerequisite would hold the request back behind other planned work: unfinished
            // implement/docs tasks the new tasks (transitively) depend on are lifted to the floor too.
            const prereqs = unfinishedPrerequisites(this.store.listTasks(p.id), created).filter((t) => (t.type === "implement" || t.type === "docs") && t.priority < floor);
            for (const t of prereqs) this.setPlannedPriority(t, floor);
            if (prereqs.length) {
              this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.priority", message: `${label}: prerequisite(s) of the requested work raised to ${floor}: ${truncateMiddle(prereqs.map((t) => `${t.key} ${t.priority} -> ${floor}`).join(", "), 400)}`, data: { floor, tasks: prereqs.map((t) => t.key) } });
            }
          }
          notes = this.applyCriteriaChanges(p, task, changes);
          this.completeTask(task, c, { decision: out.decision, summary: out.summary, tasks: created.map((t) => t.key), notes });
          this.setInput(input.id, {
            status: "applied",
            decision: out.decision,
            summary: [out.summary, ...notes].join(" "),
            taskKeys: created.map((t) => t.key),
            question: null,
            error: null,
          });
        });
        this.store.addEvent({
          projectId: p.id,
          taskId: task.id,
          type: "project.input.applied",
          level: "decision",
          message: `${label} applied: ${created.length ? `${created.length} task(s) added (${truncateMiddle(created.map((t) => t.key).join(", "), 300)})` : "no new tasks"}${notes.length ? `; ${truncateMiddle(notes.join(" "), 300)}` : ""}`,
          data: { inputId: input.id, tasks: created.map((t) => t.key) },
        });
        return;
      }
    }
  }

  /** Applies acceptance-criteria changes of a triage; completed (or running) tasks are never changed. Returns notes. */
  private applyCriteriaChanges(p: Project, task: Task, changes: NonNullable<InputTriageOutput["criteria"]>): string[] {
    const notes: string[] = [];
    if (changes.project.length) {
      const ids = new Set(this.store.listCriteria(p.id).map((x) => x.id));
      let n = 1;
      const freshId = () => {
        while (ids.has(`IAC${n}`)) n++;
        ids.add(`IAC${n}`);
        return `IAC${n}`;
      };
      let applied = 0;
      const userOwned: string[] = [];
      for (const ch of changes.project) {
        let id = ch.id?.trim() || null;
        // UAC* criteria come from the project settings: only the user changes them (Settings), never a triage.
        if (id && /^UAC\d*$/i.test(id)) {
          if (ch.action !== "add") {
            userOwned.push(id);
            continue;
          }
          id = null; // a new criterion never takes a user criterion's id
        }
        if (ch.action === "remove") {
          if (id && this.store.deleteCriterion(p.id, id)) applied++;
          else notes.push(`Criterion ${id ?? "(no id)"} to remove does not exist.`);
          continue;
        }
        if (ch.action === "update" && (!id || !ids.has(id))) {
          notes.push(`Criterion ${id ?? "(no id)"} to update does not exist; added as a new criterion.`);
        }
        const target = ch.action === "update" && id && ids.has(id) ? id : id && !ids.has(id) ? (ids.add(id), id) : freshId();
        this.store.upsertCriterion(p.id, { id: target, text: ch.text, requirementIds: [], verification: ch.verification, mandatory: ch.mandatory });
        applied++;
      }
      if (applied) {
        this.memory.put(p.id, "acceptance-criteria.md", renderAcceptance(this.store.listCriteria(p.id)));
        notes.push(`${applied} project acceptance criterion change(s) applied.`);
      }
      if (userOwned.length) notes.push(`User criteria ${[...new Set(userOwned)].join(", ")} were not changed (they come from the project settings and only you can change them there).`);
    }
    const skipped: string[] = [];
    let changedTasks = 0;
    for (const ch of changes.tasks) {
      const t = this.store.getTaskByKey(p.id, ch.taskKey) ?? this.store.getTaskByKey(p.id, slugify(ch.taskKey, 30));
      if (!t || t.status === "COMPLETED" || t.status === "CANCELLED" || t.status === "RUNNING" || t.status === "QUEUED" || t.leaseExecutionId || t.id === task.id) {
        skipped.push(`${ch.taskKey}${t ? ` (${t.status})` : " (unknown)"}`);
        continue;
      }
      this.updateTaskCriteria(t.id, ch.acceptanceCriteria.map((x) => x.trim()).filter(Boolean).slice(0, 50));
      changedTasks++;
    }
    if (changedTasks) notes.push(`Acceptance criteria of ${changedTasks} task(s) updated.`);
    if (skipped.length) {
      notes.push(`Task criteria not changed (completed, running or unknown tasks are never changed): ${skipped.join(", ")}.`);
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "project.input.criteria", level: "warn", message: `Task criteria changes skipped: ${truncateMiddle(skipped.join(", "), 400)}` });
    }
    return notes;
  }

  /**
   * Why a verification/delivery task must never run (again): it was running when the project was
   * reopened, or it belongs to an older quality/acceptance cycle than the current one. Null = current.
   */
  private staleVerifyReason(t: Task, p?: Project): string | null {
    if (!VERIFY.includes(t.type)) return null;
    if (t.input.supersededByReopen) return `the project was reopened for ${String(t.input.supersededByReopen)}`;
    if (!t.cycle) return null;
    const c = (p ?? this.mustProject(t.projectId)).counters;
    // deliver and retrospective take their round from the acceptance cycle, so they compare against acceptanceCycles.
    const current = ["quality", "security-review", "visual-review"].includes(t.type) ? (c.qualityCycles ?? 0) : (c.acceptanceCycles ?? 0);
    return t.cycle < current ? `cycle ${t.cycle} is older than the current cycle ${current}` : null;
  }

  /** Cancels a stale verification/delivery task instead of retrying or leasing it. */
  private cancelStaleVerify(t: Task, reason: string, when: string): void {
    this.store.updateTask(t.id, { status: "CANCELLED", blockedReason: `stale (${reason}); ${when}`, leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
    this.store.addEvent({ projectId: t.projectId, taskId: t.id, type: "task.cancelled", level: "warn", message: `${t.key} cancelled instead of ${when}: ${reason}; the current cycle runs its own verification and delivery` });
  }

  /** Inputs whose triage asked the user a question that is not answered yet. */
  private openQuestions(projectId: string): ProjectInputRecord[] {
    return this.store.listInputs(projectId).filter((i) => i.status === "needs_decision");
  }

  /** Cancels a live triage when a plan takes over; its input goes back to pending (the plan or a later triage handles it). */
  private supersedeLiveTriage(projectId: string, byKey: string): void {
    for (const tr of this.store.listTasks(projectId)) {
      if (tr.type !== TRIAGE || TERMINAL.includes(tr.status)) continue;
      this.cancelWithExecution(tr, `superseded by ${byKey}`);
      const inp = this.store.getInput(String(tr.input.inputId ?? ""));
      if (inp && (inp.status === "pending" || inp.status === "triaging")) this.setInput(inp.id, { status: "pending" });
    }
  }

  /** Pending inputs a (re)plan saw in its prompt (numbers up to `seenSeq`, recorded at lease time) are taken into account by that plan. */
  private markInputsPlanned(projectId: string, planningKey: string, seenSeq: number): void {
    for (const i of this.store.listInputs(projectId)) {
      if ((i.status !== "pending" && i.status !== "needs_decision") || i.seq > seenSeq) continue;
      // An open question the planner saw is settled by the plan (its blocked triage was replaced with the other work).
      const note = i.status === "needs_decision" ? ` The open question ("${truncateMiddle(i.question ?? "", 200)}") was settled by that plan.` : "";
      this.setInput(i.id, { status: "applied", decision: "included_in_plan", summary: `Taken into account by ${planningKey}.${note}`, taskKeys: [planningKey], question: null, error: null });
      const tr = i.triageTaskId ? this.store.getTask(i.triageTaskId) : undefined;
      if (tr && tr.status === "BLOCKED") this.cancelWithExecution(tr, `settled by ${planningKey}`, { decisionNeeded: null });
      this.store.addEvent({ projectId, type: "project.input.applied", level: "decision", message: `User input #${i.seq} was taken into account by ${planningKey}`, data: { inputId: i.id } });
    }
  }

  // =========================================================================
  // Worker protocol
  // =========================================================================

  registerWorker(reg: WorkerRegistration): Worker {
    const existing = this.store.getWorker(reg.workerId);
    const w = this.store.upsertWorker({
      id: reg.workerId,
      name: reg.name ?? reg.workerId,
      platform: reg.platform,
      architecture: reg.architecture,
      memoryGb: reg.memoryGB,
      capabilities: reg.capabilities,
      providers: reg.providers,
      maxConcurrent: existing?.configuredMax ?? reg.maxConcurrentAgents,
      lightSlots: existing?.configuredLight ?? reg.lightSlots ?? DEFAULT_LIGHT_SLOTS,
      workspacesDir: reg.workspacesDir,
      priority: reg.priority,
      schedule: reg.schedule,
      status: "online",
      draining: false,
      resources: reg.resources ?? null,
      version: reg.version ?? null,
      lastHeartbeat: Date.now(),
    });
    // Providers that report available again lose their auth cooldown.
    for (const ps of reg.providers) if (ps.available) this.store.setProviderCooldown(reg.workerId, ps.id, 0, "", "");
    this.store.addEvent({ type: existing ? "worker.reconnected" : "worker.registered", message: `Worker ${reg.workerId} ${existing ? "reconnected" : "registered"} (${reg.platform}/${reg.architecture}, ${reg.capabilities.length} capabilities)` });
    return w;
  }

  setWorkerLimit(workerId: string, maxConcurrent: number): Worker {
    this.store.db.prepare("UPDATE workers SET configured_max = ?, max_concurrent = ? WHERE id = ?").run(maxConcurrent, maxConcurrent, workerId);
    return this.store.getWorker(workerId)!;
  }

  /** Light slots of a worker (dashboard/API); kept across re-registrations like the concurrency limit. */
  setWorkerLightSlots(workerId: string, lightSlots: number): Worker {
    this.store.db.prepare("UPDATE workers SET configured_light = ?, light_slots = ? WHERE id = ?").run(lightSlots, lightSlots, workerId);
    return this.store.getWorker(workerId)!;
  }

  /** Asks one worker (or all) to re-detect tools and providers; delivered with its next heartbeat. */
  requestRedetect(workerId?: string): string[] {
    const ids = workerId ? [workerId] : this.store.listWorkers().filter((w) => w.status !== "offline").map((w) => w.id);
    for (const id of ids) this.redetectRequests.add(id);
    return ids;
  }

  heartbeat(hb: Heartbeat): { cancel: string[]; known: boolean; redetect: boolean } {
    const w = this.store.getWorker(hb.workerId);
    if (!w) return { cancel: [], known: false, redetect: false };
    const redetect = this.redetectRequests.delete(hb.workerId);
    const now = Date.now();
    this.store.updateWorker(hb.workerId, {
      resources: hb.resources,
      lastHeartbeat: now,
      status: hb.draining ? "draining" : "online",
      draining: hb.draining,
      ...(hb.providers ? { providers: hb.providers } : {}),
    });
    const cancel: string[] = [];
    for (const execId of hb.runningExecutions) {
      const ex = this.store.getExecution(execId);
      const task = ex ? this.store.getTask(ex.taskId) : undefined;
      if (!ex || !task || task.leaseExecutionId !== execId || ex.status !== "running") {
        cancel.push(execId); // zombie or superseded execution
        continue;
      }
      if (this.cancelRequests.has(execId)) {
        cancel.push(execId);
        continue;
      }
      this.store.db.prepare("UPDATE tasks SET lease_expires_at = ?, status = CASE WHEN status = 'QUEUED' THEN 'RUNNING' ELSE status END, updated_at = ? WHERE id = ?").run(now + this.leaseTtlMs, now, task.id);
    }
    return { cancel, known: true, redetect };
  }

  /** Role, mode, MCP servers and provider route of an agent task on a worker (no side effects). */
  private routeTask(task: Task, p: Project, worker: Worker, rctx: ReturnType<typeof routingContext>, globalProviders: GlobalProviderSettings) {
    const role = this.catalog.role(this.store, p.id, task.role ?? DEFAULT_ROLE[task.type] ?? "backend-developer");
    const mode: "code" | "structured" = CODE_TYPES.includes(task.type) ? "code" : "structured";
    const avoid = (task.input.implementerProvider as string | undefined) ?? (task.input.avoidProvider as string | undefined) ?? null;
    const mcpServers = this.mcpFor(p);
    const route = routeProvider({
      task,
      role,
      mode,
      worker,
      ...effectiveProviderPrefs(p.settings, globalProviders),
      modelOverrides: p.settings.modelOverrides,
      defaultModels: globalProviders.models,
      ollamaRoleModels: globalProviders.ollamaRoleModels,
      needsVision: task.type === "visual-review",
      // These decide what the images mean for the project; later tasks also get their written result.
      prefersVision: [TRIAGE, "analysis", "planning"].includes(task.type) && selectInputImages(this.store.listInputs(p.id), task).length > 0,
      needsMcp: mcpServers.length > 0,
      avoidProvider: avoid,
      ...rctx,
    });
    return { role, mode, mcpServers, route };
  }

  /** Leases up to `slots` tasks compatible with the worker. Atomic per task (CAS on status). */
  lease(workerId: string, slots: number): LeasedTask[] {
    const worker = this.store.getWorker(workerId);
    if (!worker || worker.draining || slots <= 0) return [];
    const now = Date.now();
    if (!withinSchedule(worker, new Date(now))) return [];
    const res = worker.resources;
    if (res) {
      if (res.onBattery && (res.batteryPercent ?? 100) < 20) return [];
      if (res.diskFreeGB !== undefined && res.diskFreeGB < 2) {
        this.notifyOnce(`disk:${workerId}`, () => this.store.addEvent({ type: "worker.resources", level: "warn", message: `Worker ${workerId} has only ${res.diskFreeGB?.toFixed(1)} GB free disk; not scheduling new tasks` }));
        return [];
      }
    }
    // Slot accounting: light tasks fill the light slots first and overflow into normal slots;
    // heavy tasks only ever use normal slots. Limit 0 pauses the worker (light slots included).
    const projectTasks = new Map<string, Task[]>();
    const isLight = (t: Task): boolean => {
      if (t.type === TRIAGE) return true;
      if (t.type !== "planning") return false;
      let all = projectTasks.get(t.projectId);
      if (!all) projectTasks.set(t.projectId, (all = this.store.listTasks(t.projectId)));
      return isLightTask(t, all);
    };
    const mine = this.store.listLeasedTasks().filter((t) => t.leaseWorkerId === workerId);
    let lightRunning = mine.filter(isLight).length;
    let heavyRunning = mine.length - lightRunning;
    const lightSlots = worker.maxConcurrent > 0 ? Math.max(0, worker.lightSlots ?? DEFAULT_LIGHT_SLOTS) : 0;
    const heavyFree = () => worker.maxConcurrent - heavyRunning - Math.max(0, lightRunning - lightSlots);
    const lightFree = () => Math.max(0, heavyFree()) + Math.max(0, lightSlots - lightRunning);
    if (res && res.memoryFreeMB < 1200 && mine.length > 0) return []; // memory pressure on small machines
    if (lightFree() <= 0) return [];

    const out: LeasedTask[] = [];
    const tasksOf = (projectId: string): Task[] => {
      let all = projectTasks.get(projectId);
      if (!all) projectTasks.set(projectId, (all = this.store.listTasks(projectId)));
      return all;
    };
    // Critical-path aware order (computed once per project and lease call): explicit priority, then the
    // number of unfinished tasks waiting on the task, then retries before fresh tasks, then age.
    const weights = new Map<string, Map<string, number>>();
    const weight = (t: Task): number => {
      let w = weights.get(t.projectId);
      if (!w) weights.set(t.projectId, (w = criticalPathWeights(tasksOf(t.projectId))));
      return w.get(t.id) ?? 0;
    };
    const byRank = (a: Task, b: Task): number => compareLeaseRank(a, b, weight);
    const queued = this.store.listTasksByStatus(["READY", "RETRYING"]);
    const ready = queued.filter((t) => t.notBefore <= now);
    // Light tasks first (a user input gets a reaction even when heavy work is queued). They cannot
    // starve heavy work: a project has at most one live triage and one live plan at a time.
    const candidates = [...ready.filter(isLight).sort(byRank), ...ready.filter((t) => !isLight(t)).sort(byRank)];
    const projects = new Map<string, Project>();
    const projectOf = (id: string): Project | undefined => {
      let p = projects.get(id);
      if (!p) {
        p = this.store.getProject(id);
        if (p) projects.set(p.id, p);
      }
      return p;
    };
    const activeByProject = new Map<string, number>();
    // Integrations of one project are serialized (merge queue): the integration head cannot move
    // between the validation of a combined state and its merge. The executor re-checks it anyway.
    const integrating = new Set<string>();
    for (const t of this.store.listLeasedTasks()) {
      // Light tasks (input triage, replans) neither count toward nor wait for the per-project limit.
      if (!isLight(t)) activeByProject.set(t.projectId, (activeByProject.get(t.projectId) ?? 0) + 1);
      if (t.type === "integrate") integrating.add(t.projectId);
    }
    const rctx = routingContext(this.store);
    const globalProviders = this.providerSettings();
    /** projectId -> null (no planning live) or the ids still allowed to run (kept, merging work). */
    const holds = new Map<string, Set<string> | null>();
    /** Admission rules without side effects: true when the task may not start now on this worker. */
    const notAdmitted = (task: Task, p: Project): boolean => {
      if (p.status !== "running") return true;
      // Planning is exempt from the per-project limit: replaced work still running must not delay the plan replacing it.
      // Light tasks are exempt too: a user input must get its triage while the project's slots run long builds.
      if (task.type !== "planning" && !isLight(task) && (activeByProject.get(p.id) ?? 0) >= p.settings.maxParallelTasks) return true;
      // While a plan is being made, other work waits: a replan would replace it anyway.
      if (task.type !== "planning") {
        if (!holds.has(p.id)) {
          const all = tasksOf(p.id);
          const planners = all.filter((t) => t.type === "planning" && PLANNING_LIVE.includes(t.status));
          // Allowed while planning: the live kept set plus every chain frozen into a live replan.
          holds.set(p.id, planners.length ? new Set([...keptOnReplan(all), ...planners.flatMap((r) => keptChain(all, r))].map((t) => t.id)) : null);
        }
        const hold = holds.get(p.id);
        if (hold && !hold.has(task.id)) return true; // kept integrations still finish while planning runs
      }
      // Workspace affinity: the repo lives on the home worker unless a git remote is configured for sync.
      if (task.type !== "bootstrap" && p.homeWorkerId && p.homeWorkerId !== workerId && !p.settings.gitRemote) return true;
      if (task.type === "bootstrap" && p.settings.homeWorkerId && p.settings.homeWorkerId !== workerId) return true;
      if (["integrate", "quality", "deliver", "preview"].includes(task.type) && p.homeWorkerId && p.homeWorkerId !== workerId) return true;
      if (task.type === "integrate" && integrating.has(p.id)) return true;
      return false;
    };
    const unmetDeps = (task: Task, p: Project): string[] =>
      task.dependencies.filter((k) => {
        const d = this.store.getTaskByKey(p.id, k);
        return d && d.status !== "COMPLETED" && d.status !== "CANCELLED";
      });
    const excludedHere = (task: Task): boolean => ((task.input.excludeWorkers as string[] | undefined) ?? []).includes(workerId);
    const missingCaps = (task: Task): string[] => normalizeCapabilities(task.requiredCaps).caps.filter((c) => !worker.capabilities.includes(c));

    // Slot hold for imminent retries: a heavy RETRYING task due within RETRY_HOLD_WINDOW_MS that this
    // worker could run (same admission, capability and routing checks, provider availability judged at
    // its due time) keeps a heavy slot and a project slot from lower-ranked work. Longer backoffs (provider
    // cooldowns, later retries) hold nothing; a hold ends at the retry's due time, when it becomes a normal
    // candidate (leased or, if it cannot run after all, no longer held), so nothing can wait on it forever.
    const reserved: Task[] = [];
    for (const r of queued) {
      if (r.status !== "RETRYING" || r.notBefore <= now || r.notBefore - now > RETRY_HOLD_WINDOW_MS || isLight(r)) continue;
      const p = projectOf(r.projectId);
      if (!p || notAdmitted(r, p) || excludedHere(r) || unmetDeps(r, p).length || this.staleVerifyReason(r, p) || missingCaps(r).length) continue;
      if (isAgentType(r.type) && !this.routeTask(r, p, worker, { ...rctx, now: r.notBefore }, globalProviders).route) continue;
      reserved.push(r);
    }
    reserved.sort(byRank);
    /** Held retry id -> the candidates deferred for it in this call (one event per retry, not per candidate). */
    const deferred = new Map<string, Task[]>();

    for (const task of candidates) {
      if (out.length >= slots || lightFree() <= 0) break;
      const light = isLight(task);
      if (!light && heavyFree() <= 0) continue; // only light tasks fit (light slot)
      let p = projectOf(task.projectId);
      if (!p) continue;
      if (notAdmitted(task, p)) continue;
      // Defensive: never start a task before its dependencies are done (whatever put it in READY).
      const unmet = unmetDeps(task, p);
      if (unmet.length) {
        if (this.store.transitionTask(task.id, ["READY", "RETRYING"], { status: "PENDING" })) {
          this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.waiting", level: "warn", message: `${task.key} was ready but its dependencies are not done (${unmet.join(", ")}); moved back to pending` });
        }
        continue;
      }
      const stale = this.staleVerifyReason(task, p);
      if (stale) {
        this.cancelStaleVerify(task, stale, "being leased");
        continue;
      }
      if (excludedHere(task)) continue;
      // Normalised at scheduling time too: tasks stored before normalisation existed may carry prose.
      const missing = missingCaps(task);
      if (missing.length) {
        this.notifyOnce(`caps:${task.id}:${workerId}`, () =>
          this.store.addEvent({ projectId: p!.id, taskId: task.id, type: "task.waiting", level: "warn", message: `${task.key} needs capabilities [${missing.join(", ")}] not offered by ${workerId}` }),
        );
        continue;
      }
      // Slot hold: checked after the admission and side-effect checks above, just before routing.
      if (!light && reserved.length) {
        const ahead = reserved.filter((r) => byRank(r, task) < 0);
        const sameProject = ahead.filter((r) => r.projectId === p!.id).length;
        const projectFull = task.type !== "planning" && (activeByProject.get(p.id) ?? 0) + sameProject >= p.settings.maxParallelTasks;
        if (ahead.length && (heavyFree() - ahead.length <= 0 || projectFull)) {
          const top = ahead[0]; // reserved is sorted by rank: the highest-ranked retry keeping the slot
          const ls = deferred.get(top.id);
          if (ls) ls.push(task);
          else deferred.set(top.id, [task]);
          continue;
        }
      }

      let agent: LeasedTask["agent"] = null;
      let provider: string | null = null;
      let model: string | null = null;
      let role: AgentDefinition | null = null;
      if (isAgentType(task.type)) {
        const routed = this.routeTask(task, p, worker, rctx, globalProviders);
        role = routed.role;
        const { mode, mcpServers, route } = routed;
        if (!route) {
          this.notifyOnce(`route:${task.id}:${workerId}`, () =>
            this.store.addEvent({ projectId: p!.id, taskId: task.id, type: "task.waiting", level: "warn", message: `${task.key}: no authorised AI provider currently available on ${workerId}; waiting (paid APIs are never enabled automatically)` }),
          );
          continue;
        }
        provider = route.provider;
        model = route.model;
        const skills = selectSkills(this.catalog.skills, {
          context: [p.assignment, p.adapter ?? "", this.memory.get(p.id, "architecture.md") ?? "", task.title, task.description].join("\n").slice(0, 40_000),
          adapter: p.adapter,
          role: role.id,
          requested: [...task.skills, ...role.skills, ...((safeArr(this.memory.get(p.id, "skills.json"))) as string[])],
          limit: 5,
        });
        const resume = task.input.resume as { provider?: string; sessionId?: string } | undefined;
        if (task.type === "planning") {
          // The inputs this planner sees in its prompt: they are taken into account when its plan applies.
          const inputsSeen = Math.max(0, ...this.store.listInputs(p.id).map((i) => i.seq));
          if (task.input.inputsSeen !== inputsSeen) {
            task.input = { ...task.input, inputsSeen };
            this.store.updateTask(task.id, { input: task.input });
          }
        }
        if (task.type === "planning" && task.input.replan) {
          // Freeze the kept list shown to the planner: exactly this set is kept when its plan applies.
          // A retry of the replan keeps what earlier attempts already promised (the chain may have moved on since).
          const before = Array.isArray(task.input.keptTargets) ? (task.input.keptTargets as string[]) : [];
          const input = { ...task.input, keptTargets: [...new Set([...before, ...keptTargetIds(this.store.listTasks(p.id))])] };
          this.store.updateTask(task.id, { input });
          task.input = input;
        }
        agent = {
          provider,
          model,
          mode,
          systemPrompt: systemPrompt(role, skills, mode),
          prompt: taskPrompt(this.promptInputs(p, task)),
          outputSchema: outputJsonSchema(schemaKey(task.type)),
          timeoutMs: (role.resourceLimits.timeoutMinutes ?? p.settings.autonomy.agentTimeoutMinutes) * 60_000,
          allowNetwork: p.settings.autonomy.allowNetworkForAgents,
          resumeSessionId: resume?.provider === provider ? (resume.sessionId ?? null) : null,
          mcpServers,
          inputImages: selectInputImages(this.store.listInputs(p.id), task),
        };
        this.store.addEvent({
          projectId: p.id,
          taskId: task.id,
          type: "routing.decision",
          level: "decision",
          message: `${task.key} → ${role.role} via ${provider}${model ? ` (${model})` : ""} on ${workerId}: ${route.reasons.join(", ") || "only option"}`,
          data: { skills: skills.map((s) => s.name) },
        });
      }

      const executionId = newId("exe");
      const leaseToken = newToken(18);
      const expires = now + this.leaseTtlMs;
      const attempt = task.attempts + 1;
      const ok = this.store.transitionTask(task.id, ["READY", "RETRYING"], {
        status: "QUEUED",
        leaseWorkerId: workerId,
        leaseExecutionId: executionId,
        leaseToken,
        leaseExpiresAt: expires,
        attempts: attempt,
        startedAt: task.startedAt ?? now,
        lastProvider: provider,
      });
      if (!ok) continue; // somebody else leased it
      this.store.createExecution({
        id: executionId,
        taskId: task.id,
        projectId: p.id,
        workerId,
        provider,
        model,
        role: role?.id ?? null,
        taskType: task.type,
        attempt,
        status: "running",
        queuedAt: task.updatedAt,
        startedAt: now,
      });
      if (task.type === TRIAGE) {
        const inp = this.store.getInput(String(task.input.inputId ?? ""));
        if (inp && inp.status !== "superseded" && inp.status !== "applied") this.setInput(inp.id, { status: "triaging", question: null, error: null });
      }
      if (task.type === "bootstrap" && !p.homeWorkerId) {
        p = this.store.updateProject(p.id, { homeWorkerId: workerId });
        projects.set(p.id, p);
      }
      if (!light) activeByProject.set(p.id, (activeByProject.get(p.id) ?? 0) + 1);
      if (task.type === "integrate") integrating.add(p.id);
      if (light) lightRunning++;
      else heavyRunning++;
      const fresh = this.store.getTask(task.id)!;
      out.push({
        executionId,
        leaseToken,
        leaseExpiresAt: expires,
        task: {
          id: fresh.id,
          key: fresh.key,
          type: fresh.type,
          title: fresh.title,
          description: fresh.description,
          role: role?.id ?? fresh.role,
          attempt,
          branch: fresh.branch,
          baseBranch: fresh.baseBranch,
          input: {
            ...fresh.input,
            worktreeKey: fresh.input.worktreeKey ?? fresh.key,
            cycle: fresh.cycle,
            // Read at lease time so a settings change before delivery still applies.
            ...(fresh.type === "deliver" ? { holdMain: p.settings.deliveryRequiresApproval && !p.counters.deliveryApprovedAt } : {}),
            // Read at lease time: the commit whose studio validation passed last decides whether the
            // branch may be merged without validating it again.
            ...(fresh.type === "integrate" || fresh.type === "conflict" ? this.targetLeaseInput(fresh) : {}),
          },
        },
        project: {
          id: p.id,
          name: p.name,
          repoPath: p.repoPath,
          repoOrigin: p.repoOrigin,
          sourcePath: p.sourcePath,
          repositoryUrl: p.repositoryUrl,
          gitRemote: p.settings.gitRemote ?? null,
          integrationBranch: "studio/integration",
          adapter: p.adapter,
          commands: p.commands as never,
          autonomy: p.settings.autonomy,
        },
        protectedPaths: this.protectedPathsFor(p.id),
        agent,
      });
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.leased", message: `${task.key} (attempt ${attempt}) leased to ${workerId}` });
    }
    for (const [rid, waiting] of deferred) {
      const r = reserved.find((x) => x.id === rid)!;
      const first = waiting[0];
      const others = waiting.length > 1 ? ` (and ${waiting.length - 1} other task(s))` : "";
      this.notifyOnce(`hold:${r.id}:${r.notBefore}:${workerId}`, () =>
        this.store.addEvent({
          projectId: first.projectId,
          taskId: first.id,
          type: "task.waiting",
          message: `${first.key}${others} waits: a slot on ${workerId} is kept for the retry of ${r.key} (due in ${Math.max(1, Math.round((r.notBefore - now) / 1000))}s, ranked higher)`,
          data: { heldFor: r.id, deferred: waiting.map((t) => t.key) },
        }),
      );
    }
    return out;
  }

  appendLogs(executionId: string, leaseToken: string, entries: Array<{ ts: number; stream: string; text: string }>): boolean {
    const ex = this.store.getExecution(executionId);
    if (!ex) return false;
    const task = this.store.getTask(ex.taskId);
    if (!task || task.leaseToken !== leaseToken) return false;
    this.store.appendLogs(executionId, entries);
    return true;
  }

  /** Processes an execution result. Idempotent: duplicates and stale leases are ignored. */
  complete(executionId: string, c: ExecutionCompletion): { accepted: boolean; reason?: string } {
    const ex = this.store.getExecution(executionId);
    if (!ex) return { accepted: false, reason: "unknown execution" };
    if (ex.status !== "running") {
      this.cancelRequests.delete(executionId);
      return { accepted: true, reason: "duplicate completion ignored" };
    }
    const task = this.store.getTask(ex.taskId);
    if (!task || task.leaseExecutionId !== executionId || task.leaseToken !== c.leaseToken) {
      this.store.updateExecution(executionId, { status: "lost", endedAt: Date.now(), error: "stale lease (task was re-assigned)" });
      this.cancelRequests.delete(executionId);
      return { accepted: false, reason: "stale lease" };
    }
    const now = Date.now();
    const fingerprint = c.status === "failed" ? failureFingerprint(c.failureClass ?? "unknown", c.error ?? "") : null;
    this.store.tx(() => {
      this.store.updateExecution(executionId, {
        status: c.status,
        failureClass: c.failureClass,
        fingerprint,
        error: c.error ? truncateMiddle(c.error, 20_000) : null,
        summary: c.summary ? truncateMiddle(c.summary, 5000) : null,
        sessionId: c.sessionId,
        usage: c.usage as Record<string, number> | null,
        endedAt: now,
        durationMs: now - ex.startedAt,
        provider: c.provider ?? ex.provider,
      });
      for (const cmd of c.commands) {
        this.store.audit({ workerId: ex.workerId, projectId: ex.projectId, executionId, actor: `worker:${ex.workerId}`, action: cmd.sandboxed ? "command(sandboxed)" : "command", detail: `${cmd.command} (cwd ${cmd.cwd})`, outcome: `exit ${cmd.exitCode} in ${cmd.durationMs}ms` });
      }
      for (const a of c.artifacts) {
        this.store.addArtifact({ projectId: ex.projectId, taskId: task.id, executionId, workerId: ex.workerId, kind: a.kind, name: a.name, workerPath: a.workerPath, storedPath: (a.meta?.storedPath as string) ?? null, sizeBytes: a.sizeBytes ?? null, mimeType: a.mimeType ?? null, meta: a.meta ?? null });
      }
      this.store.updateTask(task.id, { leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
    });
    this.cancelRequests.delete(executionId);
    if (c.status !== "cancelled") this.recordBranchValidation(task.id, c);

    const fresh = this.store.getTask(task.id)!;
    const stalePlan = fresh.type === "planning" && fresh.status !== "CANCELLED" ? this.stalePlanReason(fresh) : null;
    try {
      if (fresh.status === "CANCELLED") {
        /* user cancelled while running: keep cancelled */
      } else if (stalePlan) {
        // Not a failure (no retry): a newer plan owns the project's task graph.
        this.store.updateTask(task.id, { status: "CANCELLED", blockedReason: `stale plan ignored: ${stalePlan}` });
        this.store.addEvent({ projectId: task.projectId, taskId: task.id, type: "plan.superseded", level: "warn", message: `${task.key}: result ignored because the plan is stale (${stalePlan}); no tasks were created` });
        this.afterStalePlan(task.projectId);
      } else if (c.status === "cancelled" && this.staleVerifyReason(fresh)) {
        this.cancelStaleVerify(fresh, this.staleVerifyReason(fresh)!, "re-queued after its execution was cancelled");
      } else if (c.status === "cancelled") {
        this.store.updateTask(task.id, { status: "READY", attempts: Math.max(0, fresh.attempts - 1) });
      } else if (c.status === "failed") {
        this.handleFailure(fresh, this.store.getExecution(executionId)!, c);
      } else {
        this.handleSuccess(fresh, this.store.getExecution(executionId)!, c);
      }
    } catch (e) {
      // A malformed agent output must not crash the engine: treat as a task failure.
      this.log("error", `completion handler failed for ${task.key}`, e);
      const error = `Invalid result: ${(e as Error).message}`;
      this.handleFailure(this.store.getTask(task.id)!, this.store.getExecution(executionId)!, {
        ...c,
        status: "failed",
        // The agent answered but its output was unusable: counts as an attempt (not a provider outage).
        failureClass: "implementation_bug",
        error,
      });
    }
    this.advance(task.projectId);
    this.memory.snapshot(task.projectId);
    return { accepted: true };
  }

  // =========================================================================
  // Periodic maintenance (lease expiry, worker liveness, readiness, deadlocks)
  // =========================================================================

  tick(): void {
    const now = Date.now();
    for (const w of this.store.listWorkers()) {
      if (w.status !== "offline" && now - w.lastHeartbeat > this.workerOfflineMs) {
        this.store.updateWorker(w.id, { status: "offline" });
        this.store.addEvent({ type: "worker.offline", level: "warn", message: `Worker ${w.id} missed heartbeats; marked offline` });
      }
    }
    for (const t of this.store.listLeasedTasks()) {
      if (t.leaseExpiresAt && t.leaseExpiresAt < now) this.recoverLostLease(t, "lease expired (worker disconnected or crashed)");
    }
    for (const p of this.store.listProjects()) if (p.status === "running") this.advance(p.id);
  }

  /** Called once at startup: everything in flight is re-validated through lease expiry. */
  recover(): { requeued: number } {
    let requeued = 0;
    const now = Date.now();
    for (const t of this.store.listLeasedTasks()) {
      // Give connected workers one TTL to re-confirm their executions via heartbeat.
      if (!t.leaseExpiresAt || t.leaseExpiresAt < now) {
        this.recoverLostLease(t, "studio restarted while the task was running");
        requeued++;
      }
    }
    this.store.addEvent({ type: "studio.recovered", message: `Studio started; ${requeued} interrupted task(s) re-queued, state restored from database` });
    return { requeued };
  }

  private recoverLostLease(t: Task, reason: string): void {
    if (t.leaseExecutionId) {
      const ex = this.store.getExecution(t.leaseExecutionId);
      if (ex && ex.status === "running") this.store.updateExecution(ex.id, { status: "lost", endedAt: Date.now(), failureClass: "infrastructure_failure", error: reason });
    }
    const stale = this.staleVerifyReason(t);
    if (stale) {
      this.cancelStaleVerify(t, stale, `re-queued after ${reason}`);
      return;
    }
    const interruptions = t.infraInterruptions + 1;
    if (interruptions > 5) {
      this.blockTask(t, `Interrupted ${interruptions} times by worker/infrastructure failures (${reason})`);
      return;
    }
    this.store.updateTask(t.id, {
      status: "READY",
      attempts: Math.max(0, t.attempts - 1),
      infraInterruptions: interruptions,
      leaseExecutionId: null,
      leaseToken: null,
      leaseExpiresAt: null,
      leaseWorkerId: null,
    });
    this.store.addEvent({ projectId: t.projectId, taskId: t.id, type: "recovery.requeued", level: "warn", message: `${t.key}: ${reason}; re-queued without losing completed work` });
  }

  // =========================================================================
  // Workflow advancement
  // =========================================================================

  advance(projectId: string): void {
    const p = this.store.getProject(projectId);
    if (!p || p.status !== "running") return;
    const tasks = this.store.listTasks(projectId);
    const byKey = new Map(tasks.map((t) => [t.key, t]));

    // PENDING -> READY when dependencies are satisfied; dependency blocked -> BLOCKED.
    for (const t of tasks) {
      if (t.status !== "PENDING") continue;
      const deps = t.dependencies.map((k) => byKey.get(k));
      if (deps.every((d) => !d || d.status === "COMPLETED" || d.status === "CANCELLED")) {
        this.store.updateTask(t.id, { status: "READY" });
      } else {
        const blocked = deps.find((d) => d && d.status === "BLOCKED");
        const active = tasks.some((x) => ACTIVE.includes(x.status) || x.status === "REVIEW_REQUIRED" || x.status === "TESTING");
        if (blocked && !active) {
          this.store.updateTask(t.id, { status: "BLOCKED", blockedReason: `dependency ${blocked.key} is blocked` });
          this.store.addEvent({ projectId, taskId: t.id, type: "task.blocked", level: "error", message: `${t.key} blocked: dependency ${blocked.key} is blocked (deadlock prevention)` });
        }
      }
    }

    // Unrecoverable failures in the early phases block the project.
    for (const k of ["bootstrap", "analysis", "architecture", "planning"]) {
      const t = this.store.getTaskByKey(projectId, k);
      if (t?.status === "BLOCKED") {
        this.blockProject(projectId, `${t.title} failed: ${t.blockedReason}`);
        return;
      }
    }

    this.scheduleTriage(this.store.getProject(projectId)!);

    const fresh = this.store.listTasks(projectId);
    const live = (types: TaskType[]) => fresh.filter((t) => types.includes(t.type) && !TERMINAL.includes(t.status));
    const project = this.store.getProject(projectId)!;

    // A triage in progress may still add work, and a quality run or delivery still running from before a
    // reopen must finish first (they use the integration worktree): the next cycle waits for both.
    if ((project.phase === "IMPLEMENTATION" || project.phase === "REPAIR") && live(WORK_TYPES).length === 0 && live(["planning", TRIAGE]).length === 0 && !fresh.some((t) => (t.type === "quality" || t.type === "deliver") && t.leaseExecutionId)) {
      // Questions only the user can answer: no replan, no further cycles.
      const decisions = fresh.filter((t) => t.status === "BLOCKED" && typeof t.input.decisionNeeded === "string" && t.input.decisionNeeded);
      // Unanswered input questions hold verification even when their triage task is no longer blocked.
      const questions = this.openQuestions(projectId).filter((i) => !decisions.some((t) => t.id === i.triageTaskId));
      if (decisions.length || questions.length) {
        const parts = [...decisions.map((t) => `${t.key}: ${String(t.input.decisionNeeded)}`), ...questions.map((i) => `user input #${i.seq}: ${i.question ?? ""}`)];
        this.blockProject(projectId, `Needs your decision: ${parts.join(" | ")}. ${decisions.some((t) => t.type === TRIAGE) || questions.length ? "Answer with Add input (a new input supersedes the open question), or update" : "Update"} the task or requirements, then Resume.`);
        return;
      }
      const blockedWork = fresh.filter((t) => ["implement", "repair", "docs", "conflict"].includes(t.type) && t.status === "BLOCKED" && !t.input.replanned);
      if (blockedWork.length && (project.counters.replans ?? 0) < 1) {
        for (const b of blockedWork) this.store.updateTask(b.id, { input: { ...b.input, replanned: true } });
        this.replanProject(projectId, `blocked tasks: ${blockedWork.map((b) => `${b.key} (${truncateMiddle(b.blockedReason ?? "", 300)})`).join("; ")}`);
        return;
      }
      // Only integrated work counts: implement/docs tasks, or repairs that are their own work target
      // (quality/acceptance repairs). Review-repair helpers (input.targetTaskId) complete without
      // integrating anything themselves.
      const integrated = fresh.some(
        (t) => t.status === "COMPLETED" && (t.type === "implement" || t.type === "docs" || (t.type === "repair" && !t.input.targetTaskId)),
      );
      if (!integrated) {
        this.blockProject(projectId, "No implementation task could be completed.");
        return;
      }
      this.startQualityCycle(project);
      return;
    }

    if (project.phase === "PLANNING") {
      const planning = fresh.filter((t) => t.type === "planning");
      const latest = planning[planning.length - 1];
      if (latest && latest.status === "BLOCKED" && live(["planning"]).length === 0) {
        this.blockProject(projectId, `${latest.title} failed: ${latest.blockedReason}`);
      } else if (latest && latest.status === "CANCELLED" && live(["planning"]).length === 0) {
        // E.g. a cancelled replan: never leave the project waiting in PLANNING without a plan.
        this.blockProject(projectId, `${latest.title} was cancelled and no plan is pending; use Replan to create a new plan.`);
      }
      return;
    }

    if (project.phase === "ACCEPTANCE") {
      const n = project.counters.acceptanceCycles ?? 0;
      const acc = fresh.find((t) => t.type === "acceptance" && t.cycle === n);
      if (acc && acc.status === "BLOCKED") this.blockProject(projectId, `Acceptance review could not run: ${acc.blockedReason}`);
      return;
    }

    if (project.phase === "QUALITY") {
      const cycle = project.counters.qualityCycles ?? 0;
      const q = fresh.find((t) => t.type === "quality" && t.cycle === cycle);
      const reviews = fresh.filter((t) => (t.type === "security-review" || t.type === "visual-review") && t.cycle === cycle);
      if (q && q.status === "BLOCKED") {
        this.blockProject(projectId, `Quality verification could not run: ${q.blockedReason}`);
        return;
      }
      if (q && q.status === "COMPLETED" && reviews.every((r) => TERMINAL.includes(r.status)) && !q.input.evaluated) {
        this.store.updateTask(q.id, { input: { ...q.input, evaluated: true } });
        try {
          this.evaluateQuality(project, this.mustTask(q.id));
        } catch (e) {
          this.blockProject(projectId, `Quality evaluation failed: ${(e as Error).message}`);
        }
      }
      return;
    }

    if (project.phase === "DELIVERY") {
      // Only the newest delivery round counts (older ones may be CANCELLED by a resume).
      const latest = (type: TaskType) => fresh.filter((t) => t.type === type && t.status !== "CANCELLED").pop();
      const d = [latest("deliver"), latest("retrospective")].filter((t): t is Task => Boolean(t));
      const deliver = d.find((t) => t.type === "deliver");
      if (deliver?.status === "BLOCKED" || deliver?.status === "FAILED") {
        this.blockProject(projectId, `Delivery failed: ${deliver.blockedReason ?? "see task log"}`);
        return;
      }
      if (deliver?.status === "COMPLETED" && deliver.result?.heldForApproval === true && !project.counters.deliveryApprovedAt) {
        if (!project.counters.awaitingDeliveryApproval) {
          this.store.updateProject(projectId, { counters: { ...project.counters, awaitingDeliveryApproval: Date.now() } });
          this.store.addEvent({
            projectId,
            type: "delivery.awaiting_approval",
            level: "decision",
            message: "Delivery is ready and waits for your approval: the main branch is unchanged until you approve (the work is on studio/integration)",
          });
        }
        return;
      }
      // The retrospective is informational; delivery itself must have succeeded.
      if (deliver?.status === "COMPLETED" && d.every((t) => TERMINAL.includes(t.status)) && live([TRIAGE]).length === 0) {
        // An unanswered question of a user input must not be skipped by completing the project.
        const open = this.openQuestions(projectId);
        if (open.length) {
          this.blockProject(projectId, `Needs your decision: ${open.map((i) => `user input #${i.seq}: ${i.question ?? ""}`).join(" | ")}. Answer with Add input before the project can complete.`);
          return;
        }
        this.completeProject(projectId);
      }
    }

  }

  // =========================================================================
  // Success handlers
  // =========================================================================

  private handleSuccess(task: Task, ex: Execution, c: ExecutionCompletion): void {
    const p = this.mustProject(task.projectId);
    const out = (c.output ?? {}) as Record<string, unknown>;
    switch (task.type) {
      case "bootstrap": {
        this.store.updateProject(p.id, {
          repoPath: String(out.repoPath ?? ""),
          homeWorkerId: ex.workerId,
          adapter: p.adapter ?? (out.adapter && out.adapter !== "generic" ? String(out.adapter) : null),
        });
        for (const n of (out.notes as string[]) ?? []) this.store.addEvent({ projectId: p.id, type: "bootstrap.note", level: "decision", message: n });
        this.completeTask(task, c, out);
        return;
      }
      case "analysis": {
        // deliveryRequiresApproval defaults to false for providers/outputs that predate the field.
        const a = AnalysisOutput.parse({ deliveryRequiresApproval: false, ...out });
        if (a.deliveryRequiresApproval && !p.settings.deliveryRequiresApproval) {
          // Only ever enables the safeguard; a user's explicit setting is never turned off here.
          p.settings = { ...p.settings, deliveryRequiresApproval: true };
          this.store.updateProject(p.id, { settings: p.settings });
          a.assumptions.push("The assignment asks not to change the main branch until the user says so: delivery waits for the user's approval (studio commits on studio/* branches are internal and allowed).");
          this.store.addEvent({ projectId: p.id, type: "decision.delivery", level: "decision", message: "Delivery will wait for your approval before the main branch is updated (requested in the assignment)" });
        }
        this.memory.put(p.id, "requirements.md", renderRequirements(p, a));
        this.writeInputMemory(p.id); // the rewritten requirements keep the user-input sections
        this.memory.put(p.id, "product-specification.md", a.productSpecificationMarkdown);
        const criteria = a.acceptanceCriteria.map((x) => ({ id: x.id, text: x.text, requirementIds: x.requirementIds, verification: x.verification, mandatory: x.mandatory }));
        p.settings.acceptanceCriteria.forEach((text, i) => criteria.push({ id: `UAC${i + 1}`, text, requirementIds: [], verification: "inspection", mandatory: true }));
        this.store.replaceCriteria(p.id, criteria);
        this.memory.put(p.id, "acceptance-criteria.md", renderAcceptance(this.store.listCriteria(p.id)));
        if (a.assumptions.length || a.openQuestions.length) {
          this.memory.addDecision(
            p.id,
            "Assumptions and resolved questions",
            `# Assumptions\n\n${a.assumptions.map((x) => `- ${x}`).join("\n")}\n\n# Open questions resolved autonomously\n\n${a.openQuestions.map((q) => `- **${q.question}** → ${q.assumedAnswer}${q.blocking ? " (was blocking; assumption documented)" : ""}`).join("\n")}\n`,
          );
          for (const q of a.openQuestions.filter((x) => x.blocking))
            this.store.addEvent({ projectId: p.id, type: "decision.assumption", level: "decision", message: `Assumed: ${q.question} → ${q.assumedAnswer}` });
        }
        this.store.updateProject(p.id, { description: a.productSummary.slice(0, 500), phase: "ARCHITECTURE" });
        this.completeTask(task, c, { summary: a.productSummary, requirements: a.requirements.length, criteria: criteria.length });
        this.addTask(p, {
          key: "architecture",
          type: "architecture",
          title: "Architecture, feasibility and technology selection",
          description: "Design the architecture, select technologies and define the build/test/preview commands.",
          priority: 90,
          complexity: "complex",
        });
        return;
      }
      case "architecture": {
        const a = ArchitectureOutput.parse(out);
        if (!a.feasibility.feasible) {
          this.completeTask(task, c, { feasible: false });
          this.blockProject(p.id, `Architect judged the project infeasible with available tooling: ${a.feasibility.blockers.join("; ")} ${a.feasibility.notes}`);
          return;
        }
        this.memory.put(p.id, "architecture.md", a.architectureMarkdown);
        for (const d of a.decisions) this.memory.addDecision(p.id, d.title, `# ${d.title}\n\n## Context\n${d.context}\n\n## Decision\n${d.decision}\n\n## Consequences\n${d.consequences}\n`);
        const user = p.settings.commands;
        const commands = {
          install: user.install ?? a.commands.install,
          build: user.build ?? a.commands.build,
          test: user.test ?? a.commands.test,
          lint: user.lint ?? a.commands.lint,
          e2e: a.commands.e2e,
          preview: user.preview ?? a.commands.preview,
          previewUrl: a.commands.previewUrl,
        };
        this.memory.put(p.id, "commands.json", JSON.stringify(commands, null, 2));
        this.memory.put(p.id, "skills.json", JSON.stringify(a.skills));
        this.memory.put(p.id, "capabilities.json", JSON.stringify(this.normalizeCaps(p.id, task, a.requiredCapabilities)));
        this.memory.put(p.id, "interfaces/overview.md", a.interfaces.map((i) => `## ${i.name}\n\n${i.description}\n`).join("\n"));
        const adapter = p.settings.adapter ?? (KNOWN_ADAPTERS.includes(a.adapter) ? a.adapter : "generic");
        this.store.updateProject(p.id, { adapter, commands, phase: "PLANNING" });
        this.store.addEvent({ projectId: p.id, type: "decision.stack", level: "decision", message: `Stack: ${a.stack.map((s) => `${s.layer}=${s.technology}`).join(", ")}; adapter ${adapter}` });
        this.completeTask(task, c, { adapter, stack: a.stack });
        this.addTask(p, { key: "planning", type: "planning", title: "Task decomposition and dependency planning", priority: 90, complexity: "complex" });
        return;
      }
      case "planning": {
        const plan = PlanOutput.parse(out);
        this.applyPlan(p, task, plan, c);
        this.markInputsPlanned(p.id, task.key, Number(task.input.inputsSeen ?? 0));
        return;
      }
      case "input-triage": {
        this.applyTriage(p, task, InputTriageOutput.parse(out), c);
        return;
      }
      case "implement":
      case "docs":
      case "repair":
      case "conflict": {
        // verificationPending / needsUserDecision default to [] for providers/outputs that predate them.
        // studioWarnings is the worker's note about the validation (recorded on the target on completion), not part of the agent's report.
        const { studioWarnings: _warnings, ...agentOut } = out;
        const report = ImplementationReport.parse({ verificationPending: [], needsUserDecision: [], ...agentOut });
        if (report.needsUserDecision.length) {
          // Retrying cannot resolve a question only the user can answer: stop and ask instead of burning cycles.
          const target = task.input.targetTaskId ? this.mustTask(String(task.input.targetTaskId)) : task;
          const questions = report.needsUserDecision.join("; ");
          this.store.updateTask(task.id, { result: { ...report, diffStat: c.diffStat } });
          if (target.id !== task.id) this.completeTask(task, c, { ...report, stoppedFor: "user decision" });
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "task.decision_needed", level: "decision", message: `${target.key} needs your decision: ${truncateMiddle(questions, 400)}` });
          this.blockTask(this.mustTask(target.id), `Needs your decision: ${questions}`);
          const blocked = this.mustTask(target.id);
          this.store.updateTask(blocked.id, { input: { ...blocked.input, decisionNeeded: questions } });
          return;
        }
        if (!c.commit && task.type !== "conflict") {
          this.handleFailure(task, ex, { ...c, status: "failed", failureClass: "implementation_bug", error: `The agent produced no code changes. Report: ${report.summary}` });
          return;
        }
        if (report.incomplete.length) {
          this.handleFailure(task, ex, {
            ...c,
            status: "failed",
            failureClass: "implementation_bug",
            error: `Implementation reported incomplete items: ${report.incomplete.join("; ")}`,
          });
          return;
        }
        if (report.verificationPending.length) {
          const ran = c.gates.filter((g) => g.status !== "not_applicable").map((g) => `${g.gate}:${g.status}`).join(", ");
          this.store.addEvent({
            projectId: p.id,
            taskId: task.id,
            type: "verification.studio",
            message: `${task.key}: checks the agent could not run (${truncateMiddle(report.verificationPending.join("; "), 300)}) were run by the studio: ${ran || "no gates"}`,
          });
        }
        this.store.updateTask(task.id, { commitSha: c.commit, result: { ...report, diffStat: c.diffStat }, validation: { gates: c.gates } });
        const target = task.input.targetTaskId ? this.mustTask(String(task.input.targetTaskId)) : task;
        if (target.id !== task.id) {
          this.completeTask(task, c, { ...report });
          this.store.resolveFindingsForTask(target.id, "review");
        }
        this.requestReview(p, target, ex.provider);
        return;
      }
      case "review": {
        const r = ReviewOutput.parse(out);
        const target = this.mustTask(String(task.input.targetTaskId));
        if (target.status === "CANCELLED") {
          this.completeTask(task, c, { skipped: "target cancelled" });
          return;
        }
        this.store.resolveFindingsForTask(target.id, "review");
        const blocking = r.findings.filter((f) => f.blocking);
        for (const f of r.findings) this.store.addFinding({ projectId: p.id, taskId: target.id, source: "review", ...f });
        this.completeTask(task, c, { approve: r.approve, findings: r.findings.length, blocking: blocking.length });
        if (r.approve && blocking.length === 0) {
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "review.approved", level: "success", message: `Review approved ${target.key}: ${truncateMiddle(r.summary, 300)}` });
          this.requestIntegration(p, target);
        } else {
          const cycles = target.reviewCycles + 1;
          this.store.updateTask(target.id, { reviewCycles: cycles });
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "review.changes", level: "warn", message: `Review requested changes on ${target.key} (${blocking.length} blocking)` });
          if (cycles >= p.settings.autonomy.maxReviewCycles) {
            this.blockTask(this.mustTask(target.id), `Review still blocking after ${cycles} repair cycles: ${blocking.map((b) => b.title).join("; ")}`);
            return;
          }
          // Count existing repairs: reviewCycles restarts on a retry or resume, and a reused key would
          // return the finished repair, so nothing would run and the target would wait forever.
          const n = this.store.listTasks(p.id).filter((t) => t.type === "repair" && t.input.targetTaskId === target.id).length + 1;
          const repair = this.addTask(p, {
            key: `${target.key}-fix${n}`,
            type: "repair",
            title: `Address review findings for ${target.key}`,
            description: `Fix the blocking review findings for task "${target.title}".\n\nOriginal task description:\n${target.description}`,
            role: target.role,
            acceptanceCriteria: target.acceptanceCriteria,
            priority: target.priority + 5,
            branch: target.branch,
            baseBranch: target.baseBranch,
            requiredCaps: target.requiredCaps,
            complexity: target.complexity,
            input: { targetTaskId: target.id, worktreeKey: target.input.worktreeKey ?? target.key, findings: blocking, implementerProvider: null },
          });
          for (const f of this.store.listFindings(p.id).filter((x) => x.taskId === target.id && x.status === "open")) this.store.updateFinding(f.id, { repairTaskId: repair.id });
        }
        return;
      }
      case "integrate": {
        const target = this.mustTask(String(task.input.targetTaskId));
        if (target.status === "CANCELLED") {
          this.completeTask(task, c, { ...out, skipped: "target cancelled" });
          return;
        }
        const status = String(out.status);
        if (status === "merged" || status === "already-merged") {
          this.completeTask(task, c, out);
          this.store.updateTask(target.id, { status: "COMPLETED", completedAt: Date.now(), commitSha: (out.sha as string) ?? target.commitSha });
          this.store.resolveFindingsForTask(target.id);
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "integration.merged", level: "success", message: `${target.key} integrated (${String(out.sha ?? "").slice(0, 10)})` });
        } else if (status === "validation_failed") {
          // Merge queue: the task branch combined with the current integration head failed studio
          // validation. Nothing was merged; the target (and its dependents) wait for a fix of the
          // combined state, which goes through review and integration again.
          if (out.environment === true) {
            this.handleFailure(task, ex, { ...c, status: "failed", failureClass: "environment_failure", error: `${String(out.message ?? "studio validation blocked")}\n${truncateMiddle(String(out.validationOutput ?? ""), 4000)}` });
            return;
          }
          // The full validation output stays in this task's result (and the fix task's input).
          this.completeTask(task, c, { status, message: out.message, validationOutput: out.validationOutput });
          const prior = this.store.listTasks(p.id).filter((t) => t.type === "conflict" && t.input.targetTaskId === target.id);
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "integration.regression", level: "warn", message: `${target.key} combined with the integration branch fails studio validation; not integrated: ${truncateMiddle(String(out.message ?? ""), 300)}` });
          // Regression fixes since the target was last blocked (blocking resets the count, so a
          // resume or retry gets a fresh budget).
          const current = this.mustTask(target.id);
          const fixes = Number(current.input.regressionFixes ?? 0);
          if (fixes >= p.settings.autonomy.maxReviewCycles) {
            this.blockTask(current, `Combined with the integration branch, ${target.key} still fails studio validation after ${fixes} fix attempt(s): ${truncateMiddle(String(out.message ?? "studio validation failed"), 400)}`);
            return;
          }
          this.store.updateTask(current.id, { input: { ...current.input, regressionFixes: fixes + 1 } });
          this.addTask(p, {
            key: `${target.key}-cf${prior.length + 1}`,
            type: "conflict",
            title: `Fix ${target.key} combined with the integration branch`,
            description: `The integration branch was merged into ${target.branch} without conflicts, but the combined result fails the studio's validation (a regression from combining both sides). Fix the combined code in the task branch so the checks pass, keeping both sides' intended behaviour.`,
            role: "integration-manager",
            priority: target.priority + 10,
            branch: target.branch,
            baseBranch: target.baseBranch,
            requiredCaps: target.requiredCaps,
            input: { targetTaskId: target.id, worktreeKey: target.input.worktreeKey ?? target.key, combinationFailure: String(out.validationOutput ?? out.message ?? "") },
          });
        } else if (status === "conflict") {
          this.completeTask(task, c, out);
          const n = this.store.listTasks(p.id).filter((t) => t.type === "conflict" && t.input.targetTaskId === target.id).length + 1;
          this.addTask(p, {
            key: `${target.key}-cf${n}`,
            type: "conflict",
            title: `Resolve merge conflicts for ${target.key}`,
            description: `Merging ${target.branch} into the integration branch conflicted. Resolve the conflicts in the task branch.`,
            role: "integration-manager",
            priority: target.priority + 10,
            branch: target.branch,
            baseBranch: target.baseBranch,
            requiredCaps: target.requiredCaps,
            input: { targetTaskId: target.id, worktreeKey: target.input.worktreeKey ?? target.key, conflicts: out.conflicts ?? [] },
          });
          this.store.addEvent({ projectId: p.id, taskId: target.id, type: "integration.conflict", level: "warn", message: `Merge conflict integrating ${target.key}: ${(out.conflicts as string[] | undefined)?.join(", ")}` });
        } else {
          this.handleFailure(task, ex, { ...c, status: "failed", failureClass: "integration_conflict", error: String(out.message ?? "merge failed") });
        }
        return;
      }
      case "quality": {
        if (p.phase !== "QUALITY" || task.cycle !== (p.counters.qualityCycles ?? 0)) {
          // Finished after the project was reopened for new work: recorded, superseded by the next cycle.
          this.completeTask(task, c, { gates: c.gates, superseded: "project reopened; a new quality cycle runs after the new work" });
          return;
        }
        this.store.addGateResults(p.id, task.id, task.cycle, []); // marks the cycle in the timeline
        this.completeTask(task, c, { gates: c.gates, gui: out.gui, hasE2eTooling: out.hasE2eTooling, screenshots: out.screenshots, consoleReport: out.consoleReport });
        const screenshots = (out.screenshots as string[] | undefined) ?? [];
        this.addTask(p, {
          key: `security-${task.cycle}`,
          type: "security-review",
          title: `Security review (cycle ${task.cycle})`,
          priority: 70,
          cycle: task.cycle,
          complexity: "complex",
          input: { cycle: task.cycle },
        });
        if (screenshots.length) {
          this.addTask(p, {
            key: `visual-${task.cycle}`,
            type: "visual-review",
            title: `Visual QA of screenshots (cycle ${task.cycle})`,
            priority: 70,
            cycle: task.cycle,
            input: { cycle: task.cycle, screenshots, consoleReport: out.consoleReport ?? "" },
          });
        }
        return;
      }
      case "security-review":
      case "visual-review": {
        const r = task.type === "security-review" ? ReviewOutput.parse(out) : VisualReviewOutput.parse(out);
        const source = task.type === "security-review" ? "security" : "visual";
        for (const f of this.store.listFindings(p.id).filter((x) => x.source === source && x.status === "open")) this.store.updateFinding(f.id, { status: "superseded" });
        for (const f of r.findings) this.store.addFinding({ projectId: p.id, taskId: task.id, source, ...f });
        this.completeTask(task, c, { summary: r.summary, findings: r.findings.length });
        return;
      }
      case "acceptance": {
        const a = AcceptanceOutput.parse(out);
        if (p.phase !== "ACCEPTANCE" || task.cycle !== (p.counters.acceptanceCycles ?? 0)) {
          this.completeTask(task, c, { overall: a.overall, summary: a.summary, superseded: "project reopened; acceptance runs again after the new work" });
          return;
        }
        this.completeTask(task, c, { overall: a.overall, summary: a.summary });
        this.applyAcceptance(p, task, a);
        return;
      }
      case "deliver": {
        this.completeTask(task, c, out);
        return;
      }
      case "retrospective": {
        const r = RetrospectiveOutput.parse(out);
        const cats: Array<[keyof typeof r, string]> = [
          ["recommendations", "recommendation"],
          ["decompositionImprovements", "decomposition"],
          ["repeatedFailures", "failure"],
          ["providerObservations", "provider"],
          ["commonReviewFindings", "review"],
        ];
        for (const [k, cat] of cats) for (const text of r[k]) this.store.addLesson(p.id, cat, text);
        this.memory.put(p.id, "retrospective.md", renderRetro(r));
        this.completeTask(task, c, { lessons: cats.reduce((n, [k]) => n + r[k].length, 0) });
        return;
      }
      default:
        this.completeTask(task, c, out);
    }
  }

  /**
   * Validates and applies a plan. An effective replan REPLACES the project's unfinished work: every
   * unfinished task is cancelled and the plan's tasks become the remaining work; completed tasks stay.
   * Invalid plans throw (the planner retries with the error as feedback).
   */
  private applyPlan(p: Project, task: Task, plan: PlanOutput, c: ExecutionCompletion): void {
    const existing = this.store.listTasks(p.id);
    const isReplan = isEffectiveReplan(task, existing);
    const max = p.settings.autonomy.maxTasks;
    const workTasks = plan.tasks;
    if (workTasks.length === 0 && !isReplan) throw new Error("Plan contains no tasks");
    if (workTasks.length > max) throw new Error(`Plan has ${workTasks.length} tasks; the project limit is ${max}. Merge related work into fewer, larger tasks.`);

    // Keys: unique within the plan, never the key of finished work: COMPLETED tasks and, on a replan,
    // kept tasks (approved by review and being merged). Dependencies may point to those.
    const completed = new Set([...existing.filter((t) => t.status === "COMPLETED").map((t) => t.key), ...(isReplan ? keptChain(existing, task).map((t) => t.key) : [])]);
    const slugs = workTasks.map((t, i) => slugify(t.key, 30) || `t${i + 1}`);
    const dupes = [...new Set([...workTasks.map((t) => t.key).filter((k, i, a) => a.indexOf(k) !== i), ...slugs.filter((k, i, a) => a.indexOf(k) !== i)])];
    if (dupes.length) throw new Error(`Duplicate task keys in the plan: ${dupes.join(", ")}. Every task needs a unique key.`);
    const reused = [...new Set(slugs.filter((k) => completed.has(k)))];
    if (reused.length) {
      throw new Error(`Task key(s) ${reused.join(", ")} are already used by COMPLETED (or approved and merging) tasks. That work stays done: do not plan it again, and give new work new keys.`);
    }
    // Keys of replaced (cancelled) tasks get a suffix: branches and task rows stay distinct.
    const reserved = new Set(existing.map((t) => t.key));
    const keyMap = new Map<string, string>();
    const used = new Set<string>();
    workTasks.forEach((t, i) => {
      let k = slugs[i];
      while (reserved.has(k) || used.has(k)) k = `${k}-n`;
      used.add(k);
      keyMap.set(t.key, k);
      keyMap.set(slugs[i], k);
    });

    // Dependencies: only new keys or COMPLETED tasks (never a task that is or will be cancelled).
    const deps = new Map<string, string[]>();
    const invalid: string[] = [];
    const droppedDeps: string[] = [];
    for (const t of workTasks) {
      const own = keyMap.get(t.key)!;
      const resolved: string[] = [];
      for (const d of t.dependsOn) {
        const r = keyMap.get(d) ?? keyMap.get(slugify(d, 30)) ?? (completed.has(d) ? d : null);
        if (!r && !reserved.has(d)) droppedDeps.push(`${t.key} -> ${d}`); // never existed (typo): ignored, reported
        else if (!r || r === own) invalid.push(`${t.key} -> ${d}`);
        else if (!resolved.includes(r)) resolved.push(r);
      }
      deps.set(own, resolved);
    }
    if (invalid.length) {
      throw new Error(
        `Invalid dependencies: ${invalid.join(", ")}. A task may depend only on other tasks of this plan (by key) or on COMPLETED/kept tasks, never on unfinished tasks that this plan replaces${completed.size ? ` (${truncateMiddle([...completed].join(", "), 600)})` : ""}, never on itself.`,
      );
    }
    assertAcyclic(deps);

    this.store.tx(() => this.writePlan(p, task, plan, c, { isReplan, keyMap, deps, droppedDeps }));
  }

  /** Persists a validated plan; runs in one transaction so a failure never leaves a partial task set. */
  private writePlan(p: Project, task: Task, plan: PlanOutput, c: ExecutionCompletion, ctx: { isReplan: boolean; keyMap: Map<string, string>; deps: Map<string, string[]>; droppedDeps: string[] }): void {
    const { isReplan, keyMap, deps } = ctx;
    const workTasks = plan.tasks;
    // One observable event for every capability string the planner wrote that no worker can offer.
    this.normalizeCaps(p.id, task, [...workTasks.flatMap((t) => t.requiredCapabilities), ...plan.customRoles.flatMap((r) => r.requiredCapabilities)]);
    const caps = (xs: readonly string[]) => normalizeCapabilities(xs).caps;
    for (const r of plan.customRoles) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(r.id)) continue;
      this.store.putRole(p.id, r.id, { role: r.role, instructions: r.instructions, skills: r.skills, requiredCapabilities: caps(r.requiredCapabilities), category: "custom", preferredProviders: ["claude-code", "codex"] }, `planner:${task.key}`);
      this.store.addEvent({ projectId: p.id, type: "role.created", level: "decision", message: `Dynamic role created: ${r.role} (${r.id})` });
    }
    if (isReplan) {
      // The replan replaces all unfinished work (cancelTaskKeys is obsolete and ignored).
      const replaced = this.replaceable(this.store.listTasks(p.id), task);
      for (const t of replaced) this.cancelWithExecution(t, `replaced by ${task.key}`);
      this.store.addEvent({
        projectId: p.id,
        taskId: task.id,
        type: "plan.replaced",
        level: "decision",
        message: `Replan replaced ${replaced.length} open task(s)${replaced.length ? `: ${truncateMiddle(replaced.map((t) => t.key).join(", "), 400)}` : ""}`,
        data: { replaced: replaced.map((t) => t.key) },
      });
      // Like a resume: verification budgets restart from the current cycle for the new work.
      const pc = this.mustProject(p.id).counters;
      this.store.updateProject(p.id, { counters: { ...pc, qualityBase: pc.qualityCycles ?? 0, acceptanceBase: pc.acceptanceCycles ?? 0, fingerprints: {} } });
    }
    if (ctx.droppedDeps.length) {
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "plan.dependency", level: "warn", message: `Ignored dependencies on unknown task keys: ${truncateMiddle(ctx.droppedDeps.join(", "), 400)}` });
    }
    const projectCaps = this.projectCaps(p.id);
    const created: Task[] = [];
    for (const t of workTasks) {
      const key = keyMap.get(t.key)!;
      created.push(this.addPlannedTask(p, t, key, deps.get(key) ?? [], projectCaps));
    }
    const all = this.store.listTasks(p.id);
    if (!created.some((t) => t.type === "docs") && !all.some((t) => t.type === "docs" && t.status === "COMPLETED")) {
      let key = "documentation";
      while (all.some((t) => t.key === key)) key = `${key}-n`;
      created.push(
        this.addTask(p, {
          key,
          type: "docs",
          title: "Project documentation",
          description: "Write README.md (overview, requirements, setup, run, test, build, project structure) and any architecture notes, based on the actual code.",
          role: "documentation-engineer",
          dependencies: created.map((t) => t.key),
          priority: 10,
          requiredCaps: projectCaps,
        }),
      );
    }
    this.memory.put(
      p.id,
      `tasks/plan-${task.key}.md`,
      `# Plan (${task.key})\n\n${plan.notes}\n\n${created.map((t) => `- **${t.key}** (${t.role}) ${t.title}${t.dependencies.length ? ` ← ${t.dependencies.join(", ")}` : ""}`).join("\n")}\n`,
    );
    this.store.updateProject(p.id, { phase: "IMPLEMENTATION" });
    this.completeTask(task, c, { tasks: created.length, notes: plan.notes });
    this.store.addEvent({ projectId: p.id, type: "plan.created", level: "decision", message: `${isReplan ? "Replan" : "Plan"}: ${created.length} task(s) scheduled` });
  }

  /** Creates one implement/docs task from a planner (or triage) task description. */
  private addPlannedTask(p: Project, t: PlannedTask, key: string, dependencies: string[], projectCaps: string[]): Task {
    const role = t.role.trim().toLowerCase().replace(/\s+/g, "-");
    return this.addTask(p, {
      key,
      type: /doc/.test(role) ? "docs" : "implement",
      title: t.title,
      description: t.description,
      role,
      acceptanceCriteria: t.acceptanceCriteria,
      dependencies,
      priority: clampTaskPriority(t.priority),
      requiredCaps: [...new Set([...normalizeCapabilities(t.requiredCapabilities).caps, ...projectCaps])],
      complexity: t.complexity,
      skills: t.skills,
    });
  }

  private requestReview(p: Project, target: Task, implementerProvider: string | null): void {
    // Count existing rounds: reviewCycles only grows on rejected reviews, so a
    // re-review after a conflict resolution would otherwise reuse a finished key.
    const n = this.store.listTasks(p.id).filter((t) => t.type === "review" && t.input.targetTaskId === target.id).length + 1;
    this.store.updateTask(target.id, { status: "REVIEW_REQUIRED" });
    this.addTask(p, {
      key: `${target.key}-review${n}`,
      type: "review",
      title: `Independent review of ${target.key} (round ${n})`,
      description: `Review the changes of task "${target.title}".\n\n${target.description}`,
      acceptanceCriteria: target.acceptanceCriteria,
      priority: target.priority + 20,
      branch: target.branch,
      baseBranch: target.baseBranch,
      complexity: "complex",
      input: { targetTaskId: target.id, worktreeKey: target.input.worktreeKey ?? target.key, implementerProvider, review: true },
    });
  }

  /**
   * Remembers the latest studio validation of a task branch on its work target: the commit and
   * whether it passed. Code tasks report it with their gates (success or validation failure); an
   * integration reports a failed combined state.
   */
  private recordBranchValidation(taskId: string, c: ExecutionCompletion): void {
    const task = this.store.getTask(taskId);
    // Gates are present only when the studio validated (code tasks; integrations that had to validate).
    if (!task || !c.gates.length || !(CODE_TYPES.includes(task.type) || task.type === "integrate")) return;
    const target = task.input.targetTaskId ? this.store.getTask(String(task.input.targetTaskId)) : task;
    if (!target) return;
    const out = (c.output ?? {}) as Record<string, unknown>;
    const input: Record<string, unknown> = { ...target.input };
    // Side effects of the validation the studio undid (uncommitted companion files, rewritten files):
    // shown to the next agent working on the branch and to its reviewer; cleared by a clean validation.
    const warnings = typeof out.studioWarnings === "string" && out.studioWarnings ? out.studioWarnings : null;
    if (warnings) {
      input.studioWarnings = warnings;
      if (warnings !== target.input.studioWarnings) {
        this.store.addEvent({ projectId: task.projectId, taskId: target.id, type: "validation.warning", level: "warn", message: `${target.key}: ${truncateMiddle(warnings.split("\n")[0], 300)}` });
      }
    } else delete input.studioWarnings;
    // Only blocked gates (missing tooling) say nothing about the code: no validation result is recorded.
    const environment = c.failureClass === "environment_failure" || out.environment === true;
    if (c.commit && !environment) {
      let passed: boolean | null = null;
      if (CODE_TYPES.includes(task.type)) passed = c.status === "succeeded";
      else if (out.status === "validation_failed") passed = false;
      if (passed !== null) input.branchValidation = { commit: c.commit, passed, at: Date.now() };
    }
    this.store.updateTask(target.id, { input });
  }

  /**
   * Lease input of integrate and conflict tasks, from the target's latest studio validation: for an
   * integration the commit that passed (merged without validating again when it is the branch head),
   * for a conflict task the commit that failed (not validated again, the agent fixes it directly).
   * docsOnly: a docs target is validated with the docs subset.
   */
  private targetLeaseInput(task: Task): Record<string, unknown> {
    const target = this.store.getTask(String(task.input.targetTaskId ?? ""));
    const bv = target?.input.branchValidation as { commit?: unknown; passed?: unknown } | undefined;
    const commit = typeof bv?.commit === "string" ? bv.commit : null;
    const docsOnly = target?.type === "docs";
    if (task.type === "integrate") return { validatedCommit: bv?.passed === true ? commit : null, docsOnly };
    return { failedCommit: bv?.passed === false ? commit : null, docsOnly };
  }

  private requestIntegration(p: Project, target: Task): void {
    const n = this.store.listTasks(p.id).filter((t) => t.type === "integrate" && t.input.targetTaskId === target.id).length + 1;
    this.store.updateTask(target.id, { status: "TESTING" });
    this.addTask(p, {
      key: `${target.key}-int${n}`,
      type: "integrate",
      title: `Integrate ${target.key}`,
      priority: target.priority + 30,
      branch: target.branch,
      baseBranch: target.baseBranch,
      // Integration validates combined states with the project's tooling: same worker requirements.
      requiredCaps: target.requiredCaps,
      input: { targetTaskId: target.id, worktreeKey: target.input.worktreeKey ?? target.key },
    });
  }

  private startQualityCycle(p: Project): void {
    const cycle = (p.counters.qualityCycles ?? 0) + 1;
    if (cycle - (p.counters.qualityBase ?? 0) > p.settings.autonomy.maxQualityCycles) {
      this.blockProject(p.id, `Quality gates still failing after ${cycle - 1 - (p.counters.qualityBase ?? 0)} repair cycles.`);
      return;
    }
    this.store.updateProject(p.id, { phase: "QUALITY", counters: { ...p.counters, qualityCycles: cycle } });
    this.addTask(p, {
      key: `quality-${cycle}`,
      type: "quality",
      title: `Quality gates (cycle ${cycle})`,
      description: "Install, compile, build, lint, run unit/integration/e2e tests, capture screenshots, measure performance and audit dependencies on the integration branch.",
      priority: 80,
      cycle,
      requiredCaps: this.projectCaps(p.id),
    });
    this.store.addEvent({ projectId: p.id, type: "phase.quality", message: `Quality verification cycle ${cycle} started` });
  }

  private evaluateQuality(p: Project, q: Task): void {
    const res = (q.result ?? {}) as { gates?: GateResult[]; gui?: string; hasE2eTooling?: boolean };
    const gui = (res.gui ?? "none") as "web" | "mobile" | "game" | "desktop" | "none";
    const findings = this.store.listFindings(p.id);
    const visualTask = this.store.listTasks(p.id).find((t) => t.type === "visual-review" && t.cycle === q.cycle);
    const securityTask = this.store.listTasks(p.id).find((t) => t.type === "security-review" && t.cycle === q.cycle);
    const evaluation = evaluateGates({
      workerGates: res.gates ?? [],
      reviewFindings: findings.filter((f) => f.source === "review"),
      securityFindings: findings.filter((f) => f.source === "security"),
      visualFindings: visualTask?.status === "COMPLETED" ? findings.filter((f) => f.source === "visual") : null,
      previous: this.store.listGateResults(p.id).filter((g) => g.cycle < q.cycle),
      policy: { gui, hasE2eTooling: Boolean(res.hasE2eTooling), optional: defaultOptionalGates(gui) },
      securityReviewed: securityTask?.status === "COMPLETED",
    });
    this.store.addGateResults(p.id, q.id, q.cycle, evaluation.results);
    this.memory.put(
      p.id,
      `test-reports/quality-cycle-${q.cycle}.md`,
      `# Quality cycle ${q.cycle}\n\n| Gate | Status | Summary |\n|---|---|---|\n${evaluation.results.map((g) => `| ${g.gate} | ${g.status} | ${g.summary.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`).join("\n")}\n`,
    );
    if (evaluation.passed) {
      this.store.addEvent({ projectId: p.id, type: "quality.passed", level: "success", message: `All required quality gates passed in cycle ${q.cycle}` });
      this.startAcceptance(p, evaluation.results, evaluation.unverified.map((u) => u.gate));
      return;
    }
    if (evaluation.repairable.length === 0) {
      this.blockProject(p.id, `Required gates are blocked by missing tooling/environment: ${evaluation.environmentBlocked.map((g) => `${g.gate} (${g.summary})`).join("; ")}`);
      return;
    }
    // Repair tasks per failing gate, with repeated-failure detection.
    const counters = { ...(this.mustProject(p.id).counters) };
    const fps = { ...(counters.fingerprints ?? {}) };
    let created = 0;
    for (const g of evaluation.repairable) {
      const fp = failureFingerprint(`gate:${g.gate}`, `${g.summary}\n${g.output}`);
      fps[fp] = (fps[fp] ?? 0) + 1;
      if (fps[fp] >= 3) {
        this.store.addEvent({ projectId: p.id, type: "repair.exhausted", level: "error", message: `Gate ${g.gate} failed identically ${fps[fp]} times; automated strategies exhausted` });
        continue;
      }
      const repeated = fps[fp] === 2;
      const relevantFindings =
        g.gate === "security"
          ? findings.filter((f) => f.source === "security" && f.status === "open" && (f.blocking || f.severity === "critical"))
          : g.gate === "code_review"
            ? findings.filter((f) => f.source === "review" && f.status === "open" && f.blocking)
            : g.gate === "visual"
              ? findings.filter((f) => f.source === "visual" && f.status === "open" && f.blocking)
              : [];
      const prevRepair = this.store.listTasks(p.id).filter((t) => t.input.gate === g.gate && t.type === "repair").pop();
      this.addTask(p, {
        key: `q${q.cycle}-${g.gate.replace(/_/g, "-")}`,
        type: "repair",
        title: `Repair failing gate: ${g.gate}`,
        description: `Quality gate "${g.gate}" is ${g.status}: ${g.summary}`,
        role: repairRoleForGate(g.gate, gui),
        priority: 85,
        cycle: q.cycle,
        requiredCaps: this.projectCaps(p.id),
        input: {
          gate: g.gate,
          failureOutput: g.output || g.summary,
          findings: relevantFindings.length ? relevantFindings : undefined,
          strategyNote: repeated
            ? `This gate failed in the same way in the previous cycle despite a repair attempt (task ${prevRepair?.key ?? "?"}). The previous approach did not work: investigate the root cause more deeply and use a different approach.`
            : undefined,
          avoidProvider: repeated ? (prevRepair?.lastProvider ?? null) : null,
        },
      });
      created++;
    }
    this.store.updateProject(p.id, { counters: { ...counters, fingerprints: fps }, phase: "REPAIR" });
    if (created === 0) {
      this.blockProject(p.id, `Quality gates keep failing identically after repeated repairs: ${evaluation.repairable.map((g) => g.gate).join(", ")}`);
      return;
    }
    this.store.addEvent({ projectId: p.id, type: "repair.created", level: "warn", message: `Quality cycle ${q.cycle} failed (${evaluation.repairable.map((g) => g.gate).join(", ")}); ${created} repair task(s) created` });
  }

  private startAcceptance(p: Project, gates: GateResult[], unverified: string[]): void {
    const n = (p.counters.acceptanceCycles ?? 0) + 1;
    this.store.updateProject(p.id, { phase: "ACCEPTANCE", counters: { ...this.mustProject(p.id).counters, acceptanceCycles: n } });
    const evidence = [
      "Gate results (latest cycle):",
      ...gates.map((g) => `- ${g.gate}: ${g.status} — ${truncateMiddle(g.summary, 400)}`),
      unverified.length ? `\nNot verified (tooling unavailable / not required): ${unverified.join(", ")}` : "",
      "\nArtifacts:",
      ...this.store
        .listArtifacts(p.id)
        .slice(0, 40)
        .map((a) => `- ${a.kind}: ${a.name}`),
    ].join("\n");
    this.addTask(p, {
      key: `acceptance-${n}`,
      type: "acceptance",
      title: `Acceptance review against original requirements (round ${n})`,
      priority: 90,
      cycle: n,
      complexity: "complex",
      input: { gateEvidence: evidence },
    });
  }

  private applyAcceptance(p: Project, task: Task, a: AcceptanceOutput): void {
    const criteria = this.store.listCriteria(p.id);
    for (const c of a.criteria) if (criteria.some((x) => x.id === c.id)) this.store.updateCriterion(p.id, c.id, c.status, `${c.evidence}${c.notes ? ` — ${c.notes}` : ""}`);
    const updated = this.store.listCriteria(p.id);
    const missing = updated.filter((c) => c.mandatory && c.status !== "verified");
    this.memory.put(p.id, "acceptance-criteria.md", renderAcceptance(updated));
    this.store.addGateResults(p.id, task.id, this.mustProject(p.id).counters.qualityCycles ?? 0, [
      {
        gate: "requirements",
        status: missing.length === 0 && a.overall === "accepted" ? "passed" : "failed",
        summary: missing.length ? `${missing.length} mandatory criteria not verified: ${missing.map((m) => m.id).join(", ")}` : `all ${updated.filter((c) => c.mandatory).length} mandatory criteria verified`,
      },
    ]);
    if (a.overall === "accepted" && missing.length === 0) {
      this.store.updateProject(p.id, { phase: "DELIVERY" });
      // Keys carry the acceptance round: a resume cancels a blocked delivery and a
      // later acceptance must create a fresh one (addTask returns existing keys).
      const round = task.cycle || 1;
      const dkey = round > 1 ? `deliver-${round}` : "deliver";
      this.addTask(p, { key: dkey, type: "deliver", title: "Final delivery: reports, artifacts, release preparation", priority: 90, cycle: round });
      const fresh = this.mustProject(p.id);
      // Every delivery round needs its own approval.
      if (fresh.counters.awaitingDeliveryApproval || fresh.counters.deliveryApprovedAt)
        this.store.updateProject(p.id, { counters: { ...fresh.counters, awaitingDeliveryApproval: 0, deliveryApprovedAt: 0 } });
      this.addTask(p, {
        key: round > 1 ? `retrospective-${round}` : "retrospective",
        cycle: round,
        type: "retrospective",
        title: "Project retrospective",
        priority: 20,
        complexity: "light",
        role: "documentation-engineer",
        input: { history: this.historySummary(p.id) },
        description: this.historySummary(p.id),
      });
      this.store.addEvent({ projectId: p.id, type: "acceptance.accepted", level: "success", message: `Acceptance review passed: ${truncateMiddle(a.summary, 300)}` });
      return;
    }
    const pc = this.mustProject(p.id).counters;
    const cycles = (pc.acceptanceCycles ?? 1) - (pc.acceptanceBase ?? 0);
    if (cycles >= p.settings.autonomy.maxAcceptanceCycles + 1 || a.repairs.length === 0) {
      this.blockProject(p.id, `Acceptance rejected (${missing.map((m) => m.id).join(", ") || a.overall}): ${a.summary}`);
      return;
    }
    a.repairs.forEach((r, i) =>
      this.addTask(p, {
        key: `a${task.cycle}-fix${i + 1}`,
        type: "repair",
        title: r.title,
        description: `${r.description}\n\nUnmet acceptance criteria: ${r.criteriaIds.join(", ")}\n${updated
          .filter((c) => r.criteriaIds.includes(c.id))
          .map((c) => `- ${c.id}: ${c.text} (evidence: ${c.evidence ?? "none"})`)
          .join("\n")}`,
        role: /test|e2e/i.test(r.title + r.description) ? "qa-engineer" : /ui|page|screen|layout|visual|responsive/i.test(r.title + r.description) ? "frontend-developer" : "backend-developer",
        priority: 85,
        cycle: task.cycle,
        requiredCaps: this.projectCaps(p.id),
        input: { acceptance: true, criteriaIds: r.criteriaIds },
      }),
    );
    this.store.updateProject(p.id, { phase: "REPAIR" });
    this.store.addEvent({ projectId: p.id, type: "acceptance.rejected", level: "warn", message: `Acceptance rejected; ${a.repairs.length} repair task(s) created` });
  }

  // =========================================================================
  // Failure handling
  // =========================================================================

  private handleFailure(task: Task, ex: Execution, c: ExecutionCompletion): void {
    const p = this.mustProject(task.projectId);
    const cls = c.failureClass ?? "unknown";
    const error = c.error ?? "unknown error";
    const stale = this.staleVerifyReason(task, p);
    if (stale) {
      // Never retried: a stale delivery could fast-forward main to unverified work, a stale quality run
      // would run next to the current cycle. Not counted against any budget.
      this.store.updateExecution(ex.id, { status: "failed", failureClass: cls, error: truncateMiddle(error, 20_000) });
      this.cancelStaleVerify(task, stale, `retrying after it failed (${cls})`);
      return;
    }
    // The execution carries the reason (dashboard, retry prompt's previous failures), also when the
    // agent run itself succeeded but its result was rejected (no changes, incomplete, invalid output).
    const fp = ex.status === "failed" && ex.fingerprint ? ex.fingerprint : failureFingerprint(cls, error);
    this.store.updateExecution(ex.id, { status: "failed", failureClass: cls, error: truncateMiddle(error, 20_000), fingerprint: fp });

    // A saved session the CLI cannot resume (e.g. after a restart) is neither the agent's fault nor a
    // provider outage: forget the session and run again in a fresh one, without cooldown or attempt.
    // Only the worker's explicit class; workers with older code report Claude's exact error as provider_failure.
    const resumeLost = cls === "session_not_found" || (cls === "provider_failure" && error.startsWith(CLAUDE_RESUME_NOT_FOUND));
    if (task.input.resume && resumeLost) {
      const input: Record<string, unknown> = { ...task.input };
      delete input.resume;
      this.store.updateTask(task.id, { status: "READY", attempts: Math.max(0, task.attempts - 1), input, notBefore: Date.now() + 2000 });
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.retry", level: "warn", message: `${task.key}: the saved ${ex.provider ?? "provider"} session could not be resumed; retrying in a fresh session` });
      return;
    }

    // Provider-level failures: route elsewhere / wait, without burning an attempt.
    if (PROVIDER_FAILURES.has(cls) || (cls === "missing_credentials" && ex.provider)) {
      const until = Date.now() + (cls === "rate_limited" ? (c.retryAfterMs ?? 30 * 60_000) : cls === "missing_credentials" ? 6 * 3_600_000 : 10 * 60_000);
      if (ex.provider) this.store.setProviderCooldown(ex.workerId, ex.provider, until, error, cls);
      const providerFailures = Number(task.input.providerFailures ?? 0) + 1;
      if (providerFailures > 8) {
        this.blockTask(task, `Providers failed ${providerFailures} times (${cls}): ${truncateMiddle(error, 500)}`);
        return;
      }
      this.store.updateTask(task.id, { status: "READY", attempts: Math.max(0, task.attempts - 1), input: { ...task.input, providerFailures, avoidProvider: ex.provider }, notBefore: Date.now() + 5000 });
      this.store.addEvent({
        projectId: p.id,
        taskId: task.id,
        type: "provider.fallback",
        level: "warn",
        message: `${ex.provider ?? "provider"} ${cls.replace(/_/g, " ")} on ${ex.workerId} (until ${new Date(until).toLocaleTimeString()}); ${task.key} preserved and re-queued for another authorised provider or later`,
      });
      return;
    }
    if (cls === "environment_failure") {
      // A transient environment problem (e.g. a compiler-server hiccup) is retried on the same worker a
      // few times without charging an attempt, instead of blocking the task on a single-worker setup.
      const transient = Number(task.input.transientEnvRetries ?? 0);
      if (error.includes(TRANSIENT_ENVIRONMENT_FAILURE) && transient < 3) {
        this.store.updateTask(task.id, { status: "RETRYING", attempts: Math.max(0, task.attempts - 1), notBefore: Date.now() + 60_000 * (transient + 1), input: { ...task.input, transientEnvRetries: transient + 1 } });
        this.store.addEvent({ projectId: p.id, taskId: task.id, type: "task.retry", level: "warn", message: `${task.key}: ${TRANSIENT_ENVIRONMENT_FAILURE} on ${ex.workerId}; retrying (${transient + 1}/3) without charging an attempt` });
        return;
      }
      const excluded = [...new Set([...((task.input.excludeWorkers as string[]) ?? []), ex.workerId])];
      const others = this.store.listWorkers().filter((w) => !excluded.includes(w.id) && w.status === "online");
      if (others.length === 0 || excluded.length > 3) {
        this.blockTask(task, `Environment failure: ${truncateMiddle(error, 1500)}`);
        return;
      }
      this.store.updateTask(task.id, { status: "READY", input: { ...task.input, excludeWorkers: excluded } });
      this.store.addEvent({ projectId: p.id, taskId: task.id, type: "recovery.reassign", level: "warn", message: `${task.key}: environment failure on ${ex.workerId}; reassigning to another worker` });
      return;
    }
    if (cls === "missing_credentials") {
      this.blockTask(task, `Missing credentials: ${truncateMiddle(error, 1000)}`);
      return;
    }

    const same = fp === task.lastFingerprint;
    const max = Math.min(task.maxAttempts, p.settings.autonomy.maxTaskAttempts);
    if (task.attempts >= max) {
      this.blockTask(task, `Failed ${task.attempts} attempts (${cls}). Last error: ${truncateMiddle(error, 1500)}`);
      return;
    }
    // Capped inside the slot-hold window, so an outranking retry keeps its slot instead of losing it to
    // lower-ranked work; external causes (a registry outage) and unknown failures keep the long backoff.
    const delay = backoffMs(task.attempts, 15, 2, LONG_BACKOFF_CLASSES.has(cls) ? 600 : RETRY_BACKOFF_CAP_SECONDS);
    const input: Record<string, unknown> = { ...task.input };
    delete input.resume;
    if (c.output && typeof (c.output as Record<string, unknown>).validationOutput === "string") input.validationOutput = (c.output as Record<string, unknown>).validationOutput;
    else delete input.validationOutput;
    if (same) {
      input.strategyNote = `Attempt ${task.attempts} failed with the same error as the previous attempt. Repeating the same approach will not work: re-read the failure evidence, find the root cause and change strategy.`;
      input.avoidProvider = ex.provider;
    } else if (ex.sessionId && ex.provider && CODE_TYPES.includes(task.type)) {
      input.resume = { provider: ex.provider, sessionId: ex.sessionId };
    }
    this.store.updateTask(task.id, { status: "RETRYING", notBefore: Date.now() + delay, lastFingerprint: fp, input });
    this.store.addEvent({
      projectId: p.id,
      taskId: task.id,
      type: "task.retry",
      level: "warn",
      message: `${task.key} attempt ${task.attempts} failed (${cls}): ${truncateMiddle(error.split("\n")[0], 240)}; retry in ${Math.round(delay / 1000)}s${same ? " with a changed strategy (duplicate failure detected)" : ""}`,
      data: { fingerprint: fp },
    });
  }

  private blockTask(task: Task, reason: string): void {
    this.store.updateTask(task.id, { status: "BLOCKED", blockedReason: reason, leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
    const latest = this.store.getTask(task.id);
    if (latest && latest.input.regressionFixes !== undefined) {
      // The merge-queue fix budget counts from the last block: a resume or retry starts it afresh.
      const input: Record<string, unknown> = { ...latest.input };
      delete input.regressionFixes;
      this.store.updateTask(task.id, { input });
    }
    this.store.addEvent({ projectId: task.projectId, taskId: task.id, type: "task.blocked", level: "error", message: `${task.key} blocked: ${truncateMiddle(reason, 400)}` });
    if (task.type === TRIAGE) {
      const inp = this.store.getInput(String(task.input.inputId ?? ""));
      if (inp && inp.status !== "superseded" && inp.status !== "applied") this.setInput(inp.id, { status: "failed", error: truncateMiddle(reason, 2000) });
    }
    const ki = this.memory.get(task.projectId, "known-issues.md") ?? "# Known issues\n";
    this.memory.put(task.projectId, "known-issues.md", `${ki.replace("_None recorded yet._\n", "")}\n## ${task.key}: ${task.title}\n\n${reason}\n`);
    // A blocked target of a review/integration cycle unblocks its helper tasks.
    if (task.input.targetTaskId) {
      const target = this.store.getTask(String(task.input.targetTaskId));
      if (target && !TERMINAL.includes(target.status)) this.blockTask(target, `helper task ${task.key} blocked: ${reason}`);
    }
  }

  private blockProject(projectId: string, reason: string): void {
    const p = this.mustProject(projectId);
    if (p.status === "blocked") return;
    this.store.updateProject(projectId, { status: "blocked", blocker: reason });
    this.memory.put(projectId, "blocker-report.md", blockerReport(this.store, this.mustProject(projectId), reason));
    this.store.addEvent({ projectId, type: "project.blocked", level: "error", message: `Project blocked: ${truncateMiddle(reason, 500)}` });
    this.memory.snapshot(projectId);
  }

  private completeProject(projectId: string): void {
    const p = this.store.updateProject(projectId, { status: "completed", phase: "DONE", completedAt: Date.now() });
    this.memory.put(projectId, "final-report.md", finalReport(this.store, p));
    this.store.addEvent({ projectId, type: "project.completed", level: "success", message: "Project delivered: all required gates passed and acceptance verified" });
    this.memory.snapshot(projectId);
  }

  // =========================================================================
  // Helpers
  // =========================================================================

  private completeTask(task: Task, c: ExecutionCompletion, result: Record<string, unknown>): void {
    this.store.updateTask(task.id, { status: "COMPLETED", completedAt: Date.now(), result: { ...result, summary: result.summary ?? c.summary } });
  }

  addTask(
    p: Project,
    t: Partial<Task> & { key: string; type: TaskType; title: string },
  ): Task {
    const existing = this.store.getTaskByKey(p.id, t.key);
    if (existing) return existing; // idempotent creation
    const isCode = CODE_TYPES.includes(t.type);
    return this.store.createTask({
      projectId: p.id,
      status: "PENDING",
      description: "",
      branch: t.branch ?? (isCode ? `studio/task/${t.key}` : null),
      baseBranch: t.baseBranch ?? (isCode ? "studio/integration" : null),
      maxAttempts: p.settings.autonomy.maxTaskAttempts,
      ...t,
    });
  }

  /** Project-wide capabilities from the architecture (normalised: older projects may have stored prose). */
  private projectCaps(projectId: string): string[] {
    return normalizeCapabilities(safeArr(this.memory.get(projectId, "capabilities.json"))).caps;
  }

  /** Maps agent-written capability requirements to the worker vocabulary; reports what was dropped. */
  private normalizeCaps(projectId: string, task: Task, requested: readonly string[]): string[] {
    const { caps, dropped } = normalizeCapabilities(requested);
    if (dropped.length) {
      const list = [...new Set(dropped)].map((d) => `"${truncateMiddle(d, 80)}"`).join(", ");
      this.store.addEvent({
        projectId,
        taskId: task.id,
        type: "capabilities.normalized",
        level: "warn",
        message: `${task.key}: ignored capability requirement(s) that are not worker capabilities: ${truncateMiddle(list, 600)}`,
        data: { kept: caps, dropped },
      });
    }
    return caps;
  }

  private promptInputs(p: Project, task: Task) {
    const docs: Record<string, string | null> = {};
    // The user inputs have their own prompt section: never repeat the sections appended to a memory doc.
    for (const d of ["product-specification.md", "architecture.md", "commands.json"]) docs[d] = this.memory.get(p.id, d)?.split(INPUTS_MARKER)[0] ?? null;
    const prev = this.store
      .listExecutions({ taskId: task.id, limit: 5 })
      .filter((e) => e.status === "failed")
      .map((e) => ({ attempt: e.attempt, provider: e.provider, failureClass: e.failureClass, error: e.error }));
    const refs = this.store
      .listDocs(p.id)
      .filter((d) => d.path.startsWith("references/"))
      .map((d) => ({ name: d.path.slice(11), content: this.store.getDoc(p.id, d.path) ?? "" }));
    const lessons = this.store
      .listLessons(50)
      .filter((l) => l.status === "accepted")
      .map((l) => l.text);
    const inputs = this.store.listInputs(p.id);
    const images = new Set(selectInputImages(inputs, task).map((i) => `${i.seq}/${i.name}`));
    const userInputs = inputs.map((i) => ({
      seq: i.seq,
      createdAt: i.createdAt,
      text: i.text,
      status: i.status,
      decision: i.decision,
      summary: i.summary,
      question: i.question,
      attachments: i.attachments.map((a) =>
        isImageAttachmentName(a.name)
          ? { name: a.name, content: "", image: images.has(`${i.seq}/${a.name}`) ? ("provided" as const) : ("omitted" as const) }
          : { name: a.name, content: this.store.getDoc(p.id, a.path) ?? "" },
      ),
    }));
    // A task blocked by its review and then retried runs itself again (no repair task carries the findings).
    const open = ["implement", "docs"].includes(task.type) ? this.store.listFindings(p.id).filter((f) => f.taskId === task.id && f.source === "review" && f.status === "open" && f.blocking) : [];
    if (open.length) task = { ...task, input: { ...task.input, findings: open } };
    return { project: p, task, docs, criteria: this.store.listCriteria(p.id), tasks: this.store.listTasks(p.id), previousFailures: prev, references: refs, lessons, userInputs };
  }

  historySummary(projectId: string): string {
    const execs = this.store.listExecutions({ projectId, limit: 500 });
    const tasks = this.store.listTasks(projectId);
    const lines = [
      `Tasks: ${tasks.length} (${tasks.filter((t) => t.status === "COMPLETED").length} completed, ${tasks.filter((t) => t.status === "BLOCKED").length} blocked)`,
      `Executions: ${execs.length}; failed: ${execs.filter((e) => e.status === "failed").length}; lost: ${execs.filter((e) => e.status === "lost").length}`,
      "Failures:",
      ...execs.filter((e) => e.status === "failed").slice(0, 30).map((e) => `- ${e.taskType} via ${e.provider}: ${e.failureClass} ${truncateMiddle(e.error ?? "", 200)}`),
      "Review findings:",
      ...this.store.listFindings(projectId).slice(0, 30).map((f) => `- [${f.source}/${f.severity}] ${f.title}`),
      "Gate history:",
      ...this.store.listGateResults(projectId).map((g) => `- cycle ${g.cycle} ${g.gate}: ${g.status}`),
    ];
    return truncateMiddle(lines.join("\n"), 12_000);
  }

  private notifyOnce(key: string, fn: () => void, everyMs = 10 * 60_000): void {
    const now = Date.now();
    // Keys are per task/retry/worker: prune entries whose window has passed (they would notify again
    // anyway) at most once per window, so the map cannot grow without bound.
    this.notifyWindowMs = Math.max(this.notifyWindowMs, everyMs);
    if (now - this.notifyPrunedAt >= this.notifyWindowMs) {
      for (const [k, ts] of this.waitingNotified) if (now - ts >= this.notifyWindowMs) this.waitingNotified.delete(k);
      this.notifyPrunedAt = now;
    }
    const last = this.waitingNotified.get(key) ?? 0;
    if (now - last < everyMs) return;
    this.waitingNotified.set(key, now);
    fn();
  }

  /** Number of de-duplication entries of `notifyOnce` (tests). */
  notifyEntries(): number {
    return this.waitingNotified.size;
  }

  private mustProject(id: string): Project {
    const p = this.store.getProject(id);
    if (!p) throw new NotFoundError(`project ${id} not found`);
    return p;
  }
  private mustTask(id: string): Task {
    const t = this.store.getTask(id);
    if (!t) throw new NotFoundError(`task ${id} not found`);
    return t;
  }

  pendingCancellations(): string[] {
    return [...this.cancelRequests.keys()];
  }
}

export class NotFoundError extends Error {}

/** Kahn's algorithm over new tasks (dependencies outside `deps` are already satisfied or validated). */
function assertAcyclic(deps: Map<string, string[]>): void {
  const nodes = [...deps.keys()];
  const indeg = new Map(nodes.map((n) => [n, deps.get(n)!.filter((d) => deps.has(d)).length]));
  const queue = nodes.filter((n) => indeg.get(n) === 0);
  let seen = 0;
  while (queue.length) {
    const n = queue.shift()!;
    seen++;
    for (const m of nodes) if (deps.get(m)!.includes(n)) {
      indeg.set(m, indeg.get(m)! - 1);
      if (indeg.get(m) === 0) queue.push(m);
    }
  }
  if (seen !== nodes.length) throw new Error("The task graph contains a circular dependency. Produce an acyclic plan.");
}

/**
 * Validates tasks a triage adds next to the existing work (nothing is cancelled): keys unique and
 * never the key of an existing (COMPLETED or unfinished) task; cancelled keys get a suffix.
 * Dependencies may point to new tasks or existing non-cancelled tasks; unknown keys are dropped
 * (reported), a dependency on a cancelled task or on itself is invalid. Invalid input throws.
 */
export function validateAddedTasks(existing: Task[], tasks: PlannedTask[]): { keyMap: Map<string, string>; deps: Map<string, string[]>; droppedDeps: string[] } {
  const liveKeys = new Set(existing.filter((t) => t.status !== "CANCELLED").map((t) => t.key));
  const slugs = tasks.map((t, i) => slugify(t.key, 30) || `t${i + 1}`);
  const dupes = [...new Set([...tasks.map((t) => t.key).filter((k, i, a) => a.indexOf(k) !== i), ...slugs.filter((k, i, a) => a.indexOf(k) !== i)])];
  if (dupes.length) throw new Error(`Duplicate task keys: ${dupes.join(", ")}. Every new task needs a unique key.`);
  const reused = [...new Set(slugs.filter((k) => liveKeys.has(k)))];
  if (reused.length) {
    throw new Error(`Task key(s) ${reused.join(", ")} are already used by existing tasks (COMPLETED work stays done; unfinished tasks keep running). Give every new task a new key.`);
  }
  const reserved = new Set(existing.map((t) => t.key));
  const keyMap = new Map<string, string>();
  const used = new Set<string>();
  tasks.forEach((t, i) => {
    let k = slugs[i];
    while (reserved.has(k) || used.has(k)) k = `${k}-n`;
    used.add(k);
    keyMap.set(t.key, k);
    keyMap.set(slugs[i], k);
  });
  const deps = new Map<string, string[]>();
  const invalid: string[] = [];
  const droppedDeps: string[] = [];
  for (const t of tasks) {
    const own = keyMap.get(t.key)!;
    const resolved: string[] = [];
    for (const d of t.dependsOn) {
      const r = keyMap.get(d) ?? keyMap.get(slugify(d, 30)) ?? (liveKeys.has(d) ? d : null);
      if (!r && !reserved.has(d)) droppedDeps.push(`${t.key} -> ${d}`);
      else if (!r || r === own) invalid.push(`${t.key} -> ${d}`);
      else if (!resolved.includes(r)) resolved.push(r);
    }
    deps.set(own, resolved);
  }
  if (invalid.length) {
    throw new Error(`Invalid dependencies: ${invalid.join(", ")}. A new task may depend only on other new tasks (by key) or on existing tasks that are not cancelled, never on itself.`);
  }
  assertAcyclic(deps);
  return { keyMap, deps, droppedDeps };
}

/**
 * Lowest priority of a task added by an input triage (an explicit user request): the "user-requested"
 * band value or the highest priority among the project's unfinished agent-planned (implement/docs)
 * tasks, whichever is higher, so the request is never scheduled behind work planned before it.
 * Always applied (a triage cannot mark a user request as less important); the user can lower it
 * afterwards (PATCH /api/tasks/:id).
 */
export function userRequestPriorityFloor(tasks: Task[]): number {
  const open = tasks.filter((t) => (t.type === "implement" || t.type === "docs") && t.status !== "COMPLETED" && t.status !== "CANCELLED").map((t) => t.priority);
  return clampTaskPriority(Math.max(TASK_PRIORITY.userRequested, ...open));
}

/** Unfinished (not COMPLETED/CANCELLED) tasks the given tasks transitively depend on, by dependency key. */
export function unfinishedPrerequisites(all: Task[], from: Task[]): Task[] {
  const byKey = new Map(all.map((t) => [t.key, t]));
  const own = new Set(from.map((t) => t.id));
  const seen = new Map<string, Task>();
  const stack = from.flatMap((t) => t.dependencies);
  while (stack.length) {
    const d = byKey.get(stack.pop()!);
    if (!d || seen.has(d.id) || d.status === "COMPLETED" || d.status === "CANCELLED") continue;
    seen.set(d.id, d);
    stack.push(...d.dependencies);
  }
  return [...seen.values()].filter((t) => !own.has(t.id));
}

/** Separates the user-input sections the studio appends to requirements.md from the rest. */
const INPUTS_MARKER = "<!-- studio:user-inputs (maintained by the studio) -->";

function isAgentType(t: TaskType): boolean {
  return !["bootstrap", "integrate", "quality", "deliver", "preview"].includes(t);
}

function schemaKey(t: TaskType): OutputSchemaKey {
  return t as OutputSchemaKey;
}

function safeArr(text: string | null): unknown[] {
  if (!text) return [];
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function renderRetro(r: RetrospectiveOutput): string {
  const sec = (t: string, xs: string[]) => `## ${t}\n\n${xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_none_"}\n`;
  return [
    "# Retrospective\n",
    sec("Successful strategies", r.successfulStrategies),
    sec("Repeated failures", r.repeatedFailures),
    sec("Useful skills", r.usefulSkills),
    sec("Inefficient workflows", r.inefficientWorkflows),
    sec("Provider observations", r.providerObservations),
    sec("Common review findings", r.commonReviewFindings),
    sec("Task decomposition improvements", r.decompositionImprovements),
    sec("Recommendations (proposed; require approval before reuse)", r.recommendations),
  ].join("\n");
}

/** Worker availability windows; empty schedule means always available. */
export function withinSchedule(w: Worker, d: Date): boolean {
  if (!w.schedule?.length) return true;
  const minutes = d.getHours() * 60 + d.getMinutes();
  const parse = (s: string) => {
    const [h, m] = s.split(":").map(Number);
    return h * 60 + (m || 0);
  };
  return w.schedule.some((win) => {
    if (!win.days.includes(d.getDay())) return false;
    const from = parse(win.from);
    const to = parse(win.to);
    return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
  });
}

export type { Phase };
