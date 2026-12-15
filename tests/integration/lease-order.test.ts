import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store, type Project, type Task } from "@aicrew/persistence";
import { Catalog, criticalPathWeights, Orchestrator, RETRY_HOLD_WINDOW_MS } from "@aicrew/orchestrator";
import type { LeasedTask, WorkerRegistration } from "@aicrew/shared";

/**
 * Lease order and slot holds: within equal priority the task most other unfinished work waits on goes
 * first (critical path), retries before fresh work; a retry due shortly keeps its slot from lower-ranked
 * work instead of waiting a whole other task. The clock is controlled (fake Date), nothing sleeps.
 */
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;
let store: Store;
let orch: Orchestrator;

const worker = (id: string, extra: Partial<WorkerRegistration> = {}): WorkerRegistration => ({
  workerId: id,
  platform: "darwin",
  architecture: "arm64",
  memoryGB: 16,
  capabilities: ["git", "nodejs"],
  maxConcurrentAgents: 1,
  providers: [{ id: "fake", installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } }],
  workspacesDir: "/tmp/ws",
  priority: 0,
  schedule: [],
  resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 100 },
  ...extra,
});

const report = { summary: "done", filesChanged: ["a.js"], testsAdded: [], incomplete: [], rootCause: null, notes: "" };
const failed = (leaseToken: string) => ({
  leaseToken,
  status: "failed" as const,
  failureClass: "implementation_bug" as const,
  error: "studio validation failed",
  output: report,
  summary: null,
  sessionId: null,
  commit: "abc",
  diffStat: null,
  commands: [],
  gates: [],
  artifacts: [],
  usage: null,
  provider: null,
  retryAfterMs: null,
});

const tick = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-01T10:00:00Z"));
  dir = mkdtempSync(join(tmpdir(), "aicrew-order-"));
  store = new Store(join(dir, "db.sqlite"));
  orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 60_000 });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

type Spec = { key: string; deps?: string[]; priority?: number };
/** A project in implementation (plan applied) with implement tasks created in the given order (1 ms apart). */
function project(name: string, specs: Spec[], maxParallelTasks = 8): Project {
  const p = orch.createProject({ name, assignment: "Build a game", settings: { providerPreferences: ["fake"], maxParallelTasks } });
  for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
  const proj = store.updateProject(p.id, { phase: "IMPLEMENTATION", homeWorkerId: "w", adapter: "nodejs" });
  orch.addTask(proj, { key: "planning", type: "planning", title: "plan", status: "COMPLETED" });
  for (const s of specs) {
    tick(1);
    orch.addTask(proj, { key: s.key, type: "implement", title: s.key, acceptanceCriteria: [`${s.key} works`], dependencies: s.deps ?? [], priority: s.priority ?? 75 });
  }
  orch.advance(p.id);
  return store.getProject(p.id)!;
}
const task = (projectId: string, key: string) => store.getTaskByKey(projectId, key)!;
const keys = (ls: LeasedTask[]) => ls.map((l) => l.task.key);
/** Leaves on purpose created before the critical task: age alone would put them first. */
const CHAIN: Spec[] = [{ key: "leaf1" }, { key: "leaf2" }, { key: "core" }, { key: "a", deps: ["core"] }, { key: "b", deps: ["a"] }, { key: "c", deps: ["b"] }];

/** Leases `key` (alone on a limit-1 worker) and fails its studio validation: RETRYING with a 12-18 s backoff. */
function leaseAndFail(p: Project, key: string): Task {
  const got = orch.lease("w", 1);
  expect(keys(got)).toEqual([key]);
  orch.complete(got[0].executionId, failed(got[0].leaseToken));
  const t = task(p.id, key);
  expect(t.status).toBe("RETRYING");
  expect(t.notBefore - Date.now()).toBeGreaterThan(5_000);
  expect(t.notBefore - Date.now()).toBeLessThanOrEqual(RETRY_HOLD_WINDOW_MS);
  return t;
}

describe("lease order: critical path", () => {
  it("counts transitive unfinished dependants; follow-up work inherits its target's weight; finished dependants do not count", () => {
    const p = project("game", CHAIN);
    const core = task(p.id, "core");
    orch.addTask(p, { key: "core-review1", type: "review", title: "review core", input: { targetTaskId: core.id } });
    let w = criticalPathWeights(store.listTasks(p.id));
    const of = (k: string) => w.get(task(p.id, k).id);
    expect([of("core"), of("a"), of("b"), of("c"), of("leaf1"), of("core-review1")]).toEqual([3, 2, 1, 0, 0, 3]);
    store.updateTask(task(p.id, "c").id, { status: "CANCELLED" });
    w = criticalPathWeights(store.listTasks(p.id));
    expect(of("core")).toBe(2);
  });

  it("a task with many dependants outranks older same-priority leaf tasks", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    expect(["leaf1", "leaf2", "core"].map((k) => task(p.id, k).status)).toEqual(["READY", "READY", "READY"]);
    expect(keys(orch.lease("w", 1))).toEqual(["core"]);
  });

  it("explicit higher priority still wins over the critical path", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", [{ key: "urgent", priority: 90 }, ...CHAIN]);
    expect(keys(orch.lease("w", 1))).toEqual(["urgent"]);
    expect(task(p.id, "core").status).toBe("READY");
  });

  it("system follow-ups keep their precedence (target priority + offset) over same-project implementation", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    const leaf = task(p.id, "leaf1");
    store.updateTask(leaf.id, { status: "TESTING" });
    // Integration of a leaf (no dependants) still goes before the critical implement task: target priority + 30.
    orch.addTask(p, { key: "leaf1-int1", type: "integrate", title: "Integrate leaf1", priority: 105, input: { targetTaskId: leaf.id, worktreeKey: "leaf1" } });
    orch.advance(p.id);
    expect(task(p.id, "leaf1-int1").status).toBe("READY");
    expect(keys(orch.lease("w", 1))).toEqual(["leaf1-int1"]);
  });

  it("within equal priority and weight, a retry goes before fresh work", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", [{ key: "x" }, { key: "y" }]);
    leaseAndFail(p, "x");
    store.updateTask(task(p.id, "x").id, { notBefore: Date.now() - 1 });
    tick(1);
    // A fresh task created later with the same rank would otherwise only lose on age; make it older instead.
    store.db.prepare("UPDATE tasks SET created_at = 0 WHERE id = ?").run(task(p.id, "y").id);
    expect(keys(orch.lease("w", 1))).toEqual(["x"]);
  });
});

describe("lease order: slot hold for imminent retries", () => {
  it("a retry due in seconds keeps its slot from lower-ranked work and is leased once due", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    const core = leaseAndFail(p, "core");
    expect(orch.lease("w", 1)).toEqual([]);
    expect(task(p.id, "leaf1").status).toBe("READY");
    expect(store.listEvents(p.id).some((e) => e.type === "task.waiting" && /kept for the retry of core/.test(e.message))).toBe(true);
    tick(core.notBefore - Date.now() - 1000);
    expect(orch.lease("w", 1)).toEqual([]); // still held one second before it is due
    tick(1000);
    const got = orch.lease("w", 1);
    expect(keys(got)).toEqual(["core"]);
    expect(got[0].task.attempt).toBe(2);
    expect(task(p.id, "leaf1").status).toBe("READY");
  });

  it("one waiting event per held retry and worker, naming the first deferred task and how many others wait", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    leaseAndFail(p, "core");
    const holdEvents = () => store.listEvents(p.id).filter((e) => e.type === "task.waiting" && /kept for the retry of core/.test(e.message));
    expect(orch.lease("w", 1)).toEqual([]);
    expect(holdEvents()).toHaveLength(1);
    expect(holdEvents()[0].taskId).toBe(task(p.id, "leaf1").id);
    expect(holdEvents()[0].message).toMatch(/^leaf1 \(and 1 other task\(s\)\) waits/);
    tick(1000);
    expect(orch.lease("w", 1)).toEqual([]);
    expect(holdEvents()).toHaveLength(1); // same retry, same due time, same worker: no repeat
  });

  it("the hold is checked after the dependency and capability checks: their behaviour and messages are unchanged", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    leaseAndFail(p, "core");
    // "a" depends on the failed core; whatever put it in READY, it goes back to pending (not "held").
    store.updateTask(task(p.id, "a").id, { status: "READY" });
    store.updateTask(task(p.id, "leaf2").id, { requiredCaps: ["unity"] });
    expect(orch.lease("w", 1)).toEqual([]);
    expect(task(p.id, "a").status).toBe("PENDING");
    const events = store.listEvents(p.id).filter((e) => e.type === "task.waiting");
    expect(events.some((e) => e.taskId === task(p.id, "a").id && /moved back to pending/.test(e.message))).toBe(true);
    expect(events.some((e) => e.taskId === task(p.id, "leaf2").id && /needs capabilities \[unity\]/.test(e.message))).toBe(true);
    const hold = events.filter((e) => /kept for the retry/.test(e.message));
    expect(hold).toHaveLength(1);
    expect(hold[0].taskId).toBe(task(p.id, "leaf1").id);
    expect(hold[0].message).not.toMatch(/other task/); // only leaf1 was deferred by the hold
  });

  it("notification de-duplication entries are pruned once their window has passed", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    leaseAndFail(p, "core");
    expect(orch.lease("w", 1)).toEqual([]);
    expect(orch.notifyEntries()).toBeGreaterThan(0);
    tick(11 * 60_000);
    expect(keys(orch.lease("w", 1))).toEqual(["core"]);
    orch.cancelTask(task(p.id, "core").id);
    const ready = store.listTasks(p.id).filter((t) => t.status === "READY");
    for (const t of ready) store.updateTask(t.id, { requiredCaps: ["unity"] });
    expect(orch.lease("w", 1)).toEqual([]);
    expect(orch.notifyEntries()).toBe(ready.length); // the old hold entry is gone; only the capability notices remain
  });

  it("holds only as many slots as there are outranking retries", () => {
    orch.registerWorker(worker("w", { maxConcurrentAgents: 2 }));
    const p = project("game", CHAIN);
    const got = orch.lease("w", 1);
    expect(keys(got)).toEqual(["core"]);
    orch.complete(got[0].executionId, failed(got[0].leaseToken));
    expect(keys(orch.lease("w", 2))).toEqual(["leaf1"]); // one slot free for work, one kept for core
    expect(orch.lease("w", 2)).toEqual([]);
    tick(RETRY_HOLD_WINDOW_MS);
    expect(keys(orch.lease("w", 2))).toEqual(["core"]);
    expect(task(p.id, "leaf2").status).toBe("READY");
  });

  it("the hold also keeps the project's parallel slot", () => {
    orch.registerWorker(worker("w", { maxConcurrentAgents: 3 }));
    const p = project("game", CHAIN, 1);
    leaseAndFail(p, "core");
    expect(orch.lease("w", 3)).toEqual([]);
    tick(RETRY_HOLD_WINDOW_MS);
    expect(keys(orch.lease("w", 3))).toEqual(["core"]);
  });

  it("later agent-caused retries keep their slot too: the backoff stays inside the hold window", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999); // maximum jitter (+20 %)
    try {
      orch.registerWorker(worker("w"));
      const p = project("game", [{ key: "leaf", priority: 70 }, { key: "request", priority: 80 }]);
      const proj = store.getProject(p.id)!;
      store.updateProject(p.id, { settings: { ...proj.settings, autonomy: { ...proj.settings.autonomy, maxTaskAttempts: 10 } } });
      store.updateTask(task(p.id, "request").id, { maxAttempts: 10 });
      for (let attempt = 1; attempt <= 6; attempt++) {
        const r = leaseAndFail(p, "request"); // asserts RETRYING due within RETRY_HOLD_WINDOW_MS
        expect(r.attempts).toBe(attempt);
        expect(orch.lease("w", 1)).toEqual([]); // the slot is kept from the lower-priority task
        expect(task(p.id, "leaf").status).toBe("READY");
        tick(r.notBefore - Date.now());
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("a retry with a long cooldown (10 minutes) holds nothing", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    const core = leaseAndFail(p, "core");
    store.updateTask(core.id, { notBefore: Date.now() + 10 * 60_000 });
    expect(keys(orch.lease("w", 1))).toEqual(["leaf1"]);
  });

  it("a retry this worker cannot run (excluded worker, missing capability) holds nothing", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    const core = leaseAndFail(p, "core");
    store.updateTask(core.id, { input: { ...core.input, excludeWorkers: ["w"] } });
    expect(keys(orch.lease("w", 1))).toEqual(["leaf1"]);
    orch.cancelTask(task(p.id, "leaf1").id);
    store.updateTask(core.id, { input: { ...core.input }, requiredCaps: ["unity"] });
    expect(keys(orch.lease("w", 1))).toEqual(["leaf2"]);
  });

  it("a higher-priority task is not held back by a lower-ranked imminent retry", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    leaseAndFail(p, "core");
    orch.addTask(p, { key: "urgent", type: "implement", title: "urgent", priority: 90 });
    orch.advance(p.id);
    expect(keys(orch.lease("w", 1))).toEqual(["urgent"]);
  });

  it("light slot behaviour is unchanged: a triage is leased into the light slot while a heavy slot is held", () => {
    orch.registerWorker(worker("w"));
    const p = project("game", CHAIN);
    leaseAndFail(p, "core");
    orch.addInput(p.id, { text: "The jump feels floaty." });
    const got = orch.lease("w", 2);
    expect(got.map((l) => l.task.type)).toEqual(["input-triage"]);
    expect(task(p.id, "leaf1").status).toBe("READY");
  });
});
