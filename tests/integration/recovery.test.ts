import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import type { WorkerRegistration } from "@aicrew/shared";

/**
 * Scenario E (worker interruption), lease semantics, idempotency, pause,
 * cancellation and capability-based scheduling, exercised directly against
 * the orchestrator with a real SQLite database.
 */
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;
let store: Store;
let orch: Orchestrator;

const worker = (id: string, caps: string[], providers = ["fake"]): WorkerRegistration => ({
  workerId: id,
  platform: "darwin",
  architecture: "arm64",
  memoryGB: 16,
  capabilities: caps,
  maxConcurrentAgents: 2,
  providers: providers.map((p) => ({ id: p, installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } })),
  workspacesDir: "/tmp/ws",
  priority: 0,
  schedule: [],
  resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 100 },
});

const completion = (leaseToken: string, output: Record<string, unknown>) => ({
  leaseToken,
  status: "succeeded" as const,
  failureClass: null,
  error: null,
  output,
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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-int-"));
  store = new Store(join(dir, "db.sqlite"));
  orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 300, workerOfflineMs: 300 });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function newProject(extra: Record<string, unknown> = {}) {
  return orch.createProject({ name: "p", assignment: "build something", settings: { providerPreferences: ["fake"], ...extra } });
}

describe("worker interruption and leases (Scenario E)", () => {
  it("re-queues a task whose worker disappeared and rejects the late completion", async () => {
    orch.registerWorker(worker("w1", ["nodejs", "git"]));
    orch.registerWorker(worker("w2", ["nodejs", "git"]));
    const p = newProject();
    const [l1] = orch.lease("w1", 1);
    expect(l1.task.type).toBe("bootstrap");
    expect(store.getProject(p.id)!.homeWorkerId).toBe("w1");

    await new Promise((r) => setTimeout(r, 400)); // w1 stops heartbeating; lease expires
    orch.tick();
    const t = store.getTask(l1.task.id)!;
    expect(t.status).toBe("READY");
    expect(t.infraInterruptions).toBe(1);
    expect(store.getExecution(l1.executionId)!.status).toBe("lost");
    expect(store.getWorker("w1")!.status).toBe("offline");

    // Workspace affinity: bootstrap pinned the home worker; the retry goes back to w1 when it reconnects,
    // but a new lease is a new execution with a new token.
    orch.registerWorker(worker("w1", ["nodejs", "git"]));
    const [l2] = orch.lease("w1", 1);
    expect(l2.task.id).toBe(l1.task.id);
    expect(l2.leaseToken).not.toBe(l1.leaseToken);

    // The zombie completion from the first execution must not corrupt state.
    const stale = orch.complete(l1.executionId, completion(l1.leaseToken, { repoPath: "/x" }));
    expect(stale.accepted).toBe(true); // already marked lost → ignored as duplicate
    expect(store.getTask(l1.task.id)!.status).toBe("QUEUED");

    const ok = orch.complete(l2.executionId, completion(l2.leaseToken, { repoPath: "/repo", adapter: "nodejs" }));
    expect(ok.accepted).toBe(true);
    expect(store.getTask(l1.task.id)!.status).toBe("COMPLETED");
    // duplicate delivery of the same completion is idempotent
    expect(orch.complete(l2.executionId, completion(l2.leaseToken, {})).reason).toMatch(/duplicate/);
    expect(store.getTaskByKey(p.id, "analysis")!.status).toBe("READY");
  });

  it("heartbeats keep leases alive and tell workers to cancel superseded executions", async () => {
    orch.registerWorker(worker("w1", ["git"]));
    newProject();
    const [l] = orch.lease("w1", 1);
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const hb = orch.heartbeat({ workerId: "w1", resources: worker("w1", []).resources!, runningExecutions: [l.executionId, "exe_unknown"], draining: false });
      expect(hb.cancel).toEqual(["exe_unknown"]);
      orch.tick();
    }
    expect(store.getTask(l.task.id)!.status).toBe("RUNNING");
  });

  it("recovers in-flight work after a control plane restart (Scenario F, unit level)", async () => {
    orch.registerWorker(worker("w1", ["git"]));
    const p = newProject();
    const [l] = orch.lease("w1", 1);
    store.close();
    await new Promise((r) => setTimeout(r, 350));
    store = new Store(join(dir, "db.sqlite"));
    orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 300 });
    const r = orch.recover();
    expect(r.requeued).toBe(1);
    expect(store.getTask(l.task.id)!.status).toBe("READY");
    expect(store.getProject(p.id)!.status).toBe("running");
  });
});

describe("scheduling rules", () => {
  it("only assigns tasks to workers with the required capabilities and providers", () => {
    orch.registerWorker(worker("linux", ["git", "docker"]));
    orch.registerWorker(worker("mac", ["git", "unity"]));
    const p = newProject();
    store.createTask({ projectId: p.id, key: "unity-build", type: "implement", title: "unity", status: "READY", requiredCaps: ["unity"], role: "game-developer" });
    store.updateProject(p.id, { homeWorkerId: null });
    store.updateTask(store.getTaskByKey(p.id, "bootstrap")!.id, { status: "CANCELLED" });
    expect(orch.lease("linux", 2).map((l) => l.task.key)).toEqual([]);
    const got = orch.lease("mac", 2).map((l) => l.task.key);
    expect(got).toContain("unity-build");
  });

  it("does not lease agent work when no authorised provider is available (waits, never paid API)", () => {
    orch.registerWorker(worker("w", ["git"], []));
    const p = newProject();
    store.updateTask(store.getTaskByKey(p.id, "bootstrap")!.id, { status: "COMPLETED" });
    orch.advance(p.id);
    expect(orch.lease("w", 2)).toEqual([]);
    expect(store.listEvents(p.id).some((e) => e.type === "task.waiting")).toBe(true);
  });

  it("pause prevents new tasks; resume allows them; cancel stops everything", () => {
    orch.registerWorker(worker("w", ["git"]));
    const p = newProject();
    orch.pauseProject(p.id);
    expect(orch.lease("w", 2)).toEqual([]);
    orch.resumeProject(p.id);
    const [l] = orch.lease("w", 1);
    expect(l).toBeTruthy();
    orch.cancelProject(p.id);
    expect(orch.pendingCancellations()).toContain(l.executionId);
    const hb = orch.heartbeat({ workerId: "w", resources: worker("w", []).resources!, runningExecutions: [l.executionId], draining: false });
    expect(hb.cancel).toContain(l.executionId);
    expect(store.listTasks(p.id).every((t) => t.status === "CANCELLED")).toBe(true);
  });

  it("respects resource limits: low disk and battery stop new leases", () => {
    orch.registerWorker(worker("w", ["git"]));
    newProject();
    orch.heartbeat({ workerId: "w", resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 1 }, runningExecutions: [], draining: false });
    expect(orch.lease("w", 1)).toEqual([]);
    orch.heartbeat({ workerId: "w", resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 50, onBattery: true, batteryPercent: 10 }, runningExecutions: [], draining: false });
    expect(orch.lease("w", 1)).toEqual([]);
    orch.setWorkerLimit("w", 0);
    orch.heartbeat({ workerId: "w", resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 50 }, runningExecutions: [], draining: false });
    expect(orch.lease("w", 1)).toEqual([]);
    orch.setWorkerLimit("w", 2);
    expect(orch.lease("w", 1).length).toBe(1);
  });
});

describe("failure handling", () => {
  function toPlanning() {
    orch.registerWorker(worker("w", ["git", "nodejs"]));
    const p = newProject({ autonomy: { maxTaskAttempts: 2 } });
    for (const k of ["bootstrap", "analysis", "architecture"]) {
      orch.advance(p.id);
      const t = store.getTaskByKey(p.id, k);
      if (t) store.updateTask(t.id, { status: "COMPLETED" });
    }
    store.updateProject(p.id, { phase: "PLANNING" });
    orch.addTask(store.getProject(p.id)!, { key: "planning", type: "planning", title: "plan" });
    orch.advance(p.id);
    return p;
  }

  it("rejects cyclic plans and retries with the error, then blocks after the attempt budget", () => {
    const p = toPlanning();
    const cyclic = {
      tasks: [
        { key: "a", title: "A", description: "", role: "backend-developer", acceptanceCriteria: [], dependsOn: ["b"], priority: 50, requiredCapabilities: [], complexity: "standard", skills: [] },
        { key: "b", title: "B", description: "", role: "backend-developer", acceptanceCriteria: [], dependsOn: ["a"], priority: 50, requiredCapabilities: [], complexity: "standard", skills: [] },
      ],
      customRoles: [],
      cancelTaskKeys: [],
      notes: "",
    };
    for (let i = 0; i < 2; i++) {
      const t = store.getTaskByKey(p.id, "planning")!;
      store.updateTask(t.id, { notBefore: 0, status: t.status === "RETRYING" ? "READY" : t.status });
      const [l] = orch.lease("w", 1);
      expect(l.task.key).toBe("planning");
      orch.complete(l.executionId, completion(l.leaseToken, cyclic));
    }
    const t = store.getTaskByKey(p.id, "planning")!;
    expect(t.status).toBe("BLOCKED");
    expect(t.blockedReason).toMatch(/circular/);
    expect(store.getProject(p.id)!.status).toBe("blocked");
    expect(orch.memory.get(p.id, "blocker-report.md")).toContain("Blocker report");
  });

  it("rate limits put the provider in cooldown without consuming an attempt", () => {
    const p = toPlanning();
    const [l] = orch.lease("w", 1);
    orch.complete(l.executionId, { ...completion(l.leaseToken, {}), status: "failed", failureClass: "rate_limited", error: "usage limit reached", retryAfterMs: 3_600_000 });
    const t = store.getTaskByKey(p.id, "planning")!;
    expect(t.status).toBe("READY");
    expect(t.attempts).toBe(0);
    expect(store.providerCooldowns().find((c) => c.providerId === "fake")!.cooldownUntil).toBeGreaterThan(Date.now() + 3_000_000);
    store.updateTask(t.id, { notBefore: 0 });
    expect(orch.lease("w", 1)).toEqual([]); // only provider is cooling down → wait
  });
});

describe("workflow progression never stalls (review regressions)", () => {
  const report = { summary: "done", filesChanged: ["a.js"], testsAdded: [], incomplete: [], rootCause: null, notes: "" };

  function inImplementation() {
    orch.registerWorker(worker("w", ["git", "nodejs"]));
    const p = newProject();
    for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "IMPLEMENTATION" });
    return store.getProject(p.id)!;
  }
  const leaseKey = (key: string) => {
    const t = store.getTaskByKey(store.listProjects()[0].id, key)!;
    store.updateTask(t.id, { notBefore: 0 });
    orch.advance(t.projectId);
    const ls = orch.lease("w", 4);
    const l = ls.find((x) => x.task.key === key);
    expect(l, `lease ${key} (got ${ls.map((x) => x.task.key)})`).toBeTruthy();
    return l!;
  };

  it("a merge conflict after an approved review gets a fresh review round (B1)", () => {
    const p = inImplementation();
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    let l = leaseKey("feat");
    orch.complete(l.executionId, completion(l.leaseToken, report));
    l = leaseKey("feat-review1");
    orch.complete(l.executionId, completion(l.leaseToken, { approve: true, summary: "ok", findings: [] }));
    l = leaseKey("feat-int1");
    orch.complete(l.executionId, completion(l.leaseToken, { status: "conflict", files: ["a.js"] }));
    l = leaseKey("feat-cf1");
    orch.complete(l.executionId, completion(l.leaseToken, report));
    const r2 = store.getTaskByKey(p.id, "feat-review2");
    expect(r2, "second review round created").toBeTruthy();
    l = leaseKey("feat-review2");
    orch.complete(l.executionId, completion(l.leaseToken, { approve: true, summary: "ok", findings: [] }));
    expect(store.getTaskByKey(p.id, "feat-int2")).toBeTruthy();
  });

  it("resuming a project blocked in verification starts a fresh quality cycle (B2)", () => {
    const p = inImplementation();
    store.updateProject(p.id, { phase: "QUALITY", status: "blocked", blocker: "gates keep failing", counters: { qualityCycles: 4, acceptanceCycles: 0, fingerprints: { x: 3 } } });
    orch.addTask(p, { key: "quality-4", type: "quality", title: "q4", cycle: 4 });
    const q4 = store.getTaskByKey(p.id, "quality-4")!;
    store.updateTask(q4.id, { status: "COMPLETED", input: { evaluated: true } });
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    store.updateTask(store.getTaskByKey(p.id, "feat")!.id, { status: "COMPLETED" });
    orch.resumeProject(p.id);
    const after = store.getProject(p.id)!;
    expect(after.status).toBe("running");
    expect(after.counters.fingerprints).toEqual({});
    expect(store.getTaskByKey(p.id, "quality-5"), "fresh quality cycle").toBeTruthy();
    expect(after.phase).toBe("QUALITY");
  });

  it("a blocked replan or acceptance task blocks the project instead of hanging (B3)", () => {
    const p = inImplementation();
    store.updateProject(p.id, { phase: "PLANNING" });
    orch.addTask(p, { key: "replan-1", type: "planning", title: "Replan (#1)" });
    store.updateTask(store.getTaskByKey(p.id, "replan-1")!.id, { status: "BLOCKED", blockedReason: "plan too large" });
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("blocked");

    const p2 = orch.createProject({ name: "p2", assignment: "x", settings: { providerPreferences: ["fake"] } });
    store.updateProject(p2.id, { phase: "ACCEPTANCE", counters: { acceptanceCycles: 1 } });
    orch.addTask(store.getProject(p2.id)!, { key: "acceptance-1", type: "acceptance", title: "acc", cycle: 1 });
    store.updateTask(store.getTaskByKey(p2.id, "acceptance-1")!.id, { status: "BLOCKED", blockedReason: "no provider" });
    orch.advance(p2.id);
    expect(store.getProject(p2.id)!.status).toBe("blocked");
  });

  it("a blocked delivery never marks the project completed (M4)", () => {
    const p = inImplementation();
    store.updateProject(p.id, { phase: "DELIVERY" });
    orch.addTask(p, { key: "deliver", type: "deliver", title: "deliver" });
    orch.addTask(p, { key: "retrospective", type: "retrospective", title: "retro" });
    store.updateTask(store.getTaskByKey(p.id, "deliver")!.id, { status: "BLOCKED", blockedReason: "fast-forward failed" });
    store.updateTask(store.getTaskByKey(p.id, "retrospective")!.id, { status: "COMPLETED" });
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("blocked");
  });

  it("a project blocked at delivery can be resumed, re-accepted and completed", () => {
    const p = inImplementation();
    store.updateProject(p.id, { phase: "DELIVERY", counters: { qualityCycles: 1, acceptanceCycles: 1 } });
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    store.updateTask(store.getTaskByKey(p.id, "feat")!.id, { status: "COMPLETED" });
    orch.addTask(p, { key: "deliver", type: "deliver", title: "deliver", cycle: 1 });
    orch.addTask(p, { key: "retrospective", type: "retrospective", title: "retro", cycle: 1 });
    store.updateTask(store.getTaskByKey(p.id, "deliver")!.id, { status: "BLOCKED", blockedReason: "disk full" });
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("blocked");
    orch.resumeProject(p.id);
    expect(store.getTaskByKey(p.id, "deliver")!.status).toBe("CANCELLED");
    expect(store.getProject(p.id)!.status).toBe("running");
    expect(store.getTaskByKey(p.id, "quality-2"), "re-verification started").toBeTruthy();
    // Re-verification passes: simulate the fresh acceptance round.
    store.updateProject(p.id, { phase: "ACCEPTANCE", counters: { ...store.getProject(p.id)!.counters, acceptanceCycles: 2 } });
    for (const t of store.listTasks(p.id)) if (!["COMPLETED", "CANCELLED"].includes(t.status)) store.updateTask(t.id, { status: "CANCELLED" });
    orch.addTask(store.getProject(p.id)!, { key: "acceptance-2", type: "acceptance", title: "acc", cycle: 2 });
    let l = leaseKey("acceptance-2");
    orch.complete(l.executionId, completion(l.leaseToken, { overall: "accepted", summary: "ok", criteria: [], repairs: [] }));
    expect(store.getProject(p.id)!.phase).toBe("DELIVERY");
    l = leaseKey("deliver-2");
    orch.complete(l.executionId, completion(l.leaseToken, {}));
    store.updateTask(store.getTaskByKey(p.id, "retrospective-2")!.id, { status: "COMPLETED" });
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("completed");
  });
});
