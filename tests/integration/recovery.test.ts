import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
    // A controlled clock: real timers made this depend on the machine's load (a late timer let the
    // 300 ms lease expire between heartbeats). Three 150 ms steps still outlive one TTL.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    orch.registerWorker(worker("w1", ["git"]));
    newProject();
    const [l] = orch.lease("w1", 1);
    for (let i = 0; i < 3; i++) {
      now += 150;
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

  it.each(["retry", "resume"] as const)("a task blocked by its review gets the open findings on %s, and a later rejection creates a new repair", (how) => {
    const p = inImplementation();
    const finding = (title: string) => ({ severity: "major", file: "a.js", line: 1, title, description: "d", evidence: "e", suggestion: "s", blocking: true });
    const reject = (key: string, title: string) => {
      const l = leaseKey(key);
      orch.complete(l.executionId, completion(l.leaseToken, { approve: false, summary: "no", findings: [finding(title)] }));
    };
    const work = (key: string) => {
      const l = leaseKey(key);
      orch.complete(l.executionId, completion(l.leaseToken, report));
      return l;
    };
    orch.updateSettings(p.id, { autonomy: { maxReviewCycles: 2 } });
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    // Other open work: a project with only blocked work is replanned instead.
    orch.addTask(p, { key: "other", type: "implement", title: "Other", requiredCaps: ["unity"] });
    work("feat");
    reject("feat-review1", "First problem");
    work("feat-fix1");
    reject("feat-review2", "Second problem");
    const feat = store.getTaskByKey(p.id, "feat")!;
    expect(feat.status).toBe("BLOCKED");

    if (how === "retry") orch.retryTask(feat.id);
    else {
      store.updateProject(p.id, { status: "blocked", blocker: "feat" });
      orch.resumeProject(p.id);
    }
    const prompt = work("feat").agent!.prompt;
    expect(prompt).toContain("Second problem");
    expect(prompt).not.toContain("First problem"); // resolved by the second review
    reject("feat-review3", "Third problem");
    expect(store.getTaskByKey(p.id, "feat-fix2")).toMatchObject({ type: "repair" });
    expect(work("feat-fix2").agent!.prompt).toContain("Third problem");
    expect(store.getTaskByKey(p.id, "feat-review4"), "the repair is reviewed again").toBeTruthy();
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

describe("one plan per project and capability normalisation", () => {
  const planTask = (key: string, caps: string[] = []) => ({ key, title: key, description: "", role: "backend-developer", acceptanceCriteria: [], dependsOn: [] as string[], priority: 50, requiredCapabilities: caps, complexity: "standard", skills: [] });
  const plan = (...tasks: ReturnType<typeof planTask>[]) => ({ tasks, customRoles: [], cancelTaskKeys: [], notes: "" });

  function inPlanning() {
    orch.registerWorker(worker("w", ["git", "nodejs", "unity"]));
    const p = newProject();
    for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "PLANNING", homeWorkerId: "w" });
    orch.addTask(store.getProject(p.id)!, { key: "planning", type: "planning", title: "plan" });
    orch.advance(p.id);
    return p;
  }
  const leaseAll = () => {
    for (const t of store.listTasks(store.listProjects()[0].id)) if (t.notBefore) store.updateTask(t.id, { notBefore: 0 });
    return orch.lease("w", 4);
  };
  const liveWork = (projectId: string) =>
    store.listTasks(projectId).filter((t) => (t.type === "implement" || t.type === "docs") && t.status !== "CANCELLED" && t.status !== "COMPLETED").map((t) => t.key).sort();
  const workKeys = (projectId: string) => store.listTasks(projectId).filter((t) => t.type === "implement" || t.type === "docs").map((t) => t.key).sort();

  it("a replan supersedes a leased original plan; its late result, a retry or a re-queue never applies a second plan", () => {
    const p = inPlanning();
    const [orig] = leaseAll();
    expect(orig.task.key).toBe("planning");

    orch.replanProject(p.id, "raised maxTasks");
    const superseded = store.getTaskByKey(p.id, "planning")!;
    expect(superseded.status).toBe("CANCELLED");
    expect(superseded.input.supersededBy).toBe("replan-1");
    expect(superseded.leaseExecutionId).toBeNull();
    expect(orch.pendingCancellations()).toContain(orig.executionId);
    // The running execution is told to stop and its late result is ignored.
    const hb = orch.heartbeat({ workerId: "w", resources: worker("w", []).resources!, runningExecutions: [orig.executionId], draining: false });
    expect(hb.cancel).toContain(orig.executionId);
    orch.complete(orig.executionId, completion(orig.leaseToken, plan(planTask("scaffold"), planTask("game"))));
    expect(workKeys(p.id)).toEqual([]);

    // A manual retry of the superseded plan is refused (no wasted agent session).
    expect(() => orch.retryTask(superseded.id)).toThrow(/superseded by replan-1/);
    try {
      orch.retryTask(superseded.id);
    } catch (e) {
      expect((e as { statusCode?: number }).statusCode).toBe(409);
    }

    // Even if it runs anyway (e.g. re-queued from a database written before this fix), only the replan applies.
    store.updateTask(superseded.id, { status: "READY" });
    const leases = leaseAll();
    const replan = leases.find((l) => l.task.key === "replan-1")!;
    const again = leases.find((l) => l.task.key === "planning")!;
    expect(replan && again).toBeTruthy();
    orch.complete(replan.executionId, completion(replan.leaseToken, plan(planTask("scaffold"), planTask("game"))));
    // No plan had ever completed, so replan-1 is the initial plan: the documentation task is added.
    expect(workKeys(p.id)).toEqual(["documentation", "game", "scaffold"]);
    orch.complete(again.executionId, completion(again.leaseToken, plan(planTask("scaffold"), planTask("game"), planTask("docs"))));
    expect(workKeys(p.id)).toEqual(["documentation", "game", "scaffold"]);
    const ignored = store.getTaskByKey(p.id, "planning")!;
    expect(ignored.status).toBe("CANCELLED");
    expect(store.listEvents(p.id).some((e) => e.type === "plan.superseded")).toBe(true);
    expect(store.listEvents(p.id).some((e) => e.type === "task.retry" && e.taskId === ignored.id)).toBe(false);
    expect(store.getProject(p.id)!.status).toBe("running");
    expect(store.getProject(p.id)!.phase).toBe("IMPLEMENTATION");
  });

  it("a replan before any plan completed is an initial plan; a true replan keeps revision semantics", () => {
    const p = inPlanning();
    store.updateTask(store.getTaskByKey(p.id, "planning")!.id, { status: "BLOCKED", blockedReason: "plan too large" });
    orch.replanProject(p.id, "raised maxTasks");
    expect(store.getProject(p.id)!.status).toBe("running");
    // Empty plan: rejected like any initial plan (retry, nothing created).
    let [l] = leaseAll();
    expect(l.task.key).toBe("replan-1");
    orch.complete(l.executionId, completion(l.leaseToken, plan()));
    expect(store.getTaskByKey(p.id, "replan-1")!.status).toBe("RETRYING");
    [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold"))));
    expect(workKeys(p.id)).toEqual(["documentation", "scaffold"]);

    // A true replan (a plan already completed) may be empty: open work is replaced, documentation is still guaranteed.
    const replan2 = orch.replanProject(p.id, "revise");
    l = leaseAll().find((x) => x.task.key === replan2.key)!;
    orch.complete(l.executionId, completion(l.leaseToken, plan()));
    expect(store.getTaskByKey(p.id, replan2.key)!.status).toBe("COMPLETED");
    expect(liveWork(p.id)).toEqual(["documentation-n"]);
  });

  it("a replan replaces all unfinished work: open and running tasks are cancelled, completed work stays, no duplicates", () => {
    const p = inPlanning();
    orch.setWorkerLimit("w", 4);
    let [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold"), { ...planTask("game"), dependsOn: ["scaffold"] }, planTask("audio"))));
    expect(liveWork(p.id)).toEqual(["audio", "documentation", "game", "scaffold"]);
    // scaffold completed, audio running (leased), game + documentation open.
    const scaffold = store.getTaskByKey(p.id, "scaffold")!;
    store.updateTask(scaffold.id, { status: "COMPLETED" });
    orch.advance(p.id);
    const audio = leaseAll().find((x) => x.task.key === "audio")!;
    expect(audio).toBeTruthy();

    orch.replanProject(p.id, "new direction");
    // While planning is live, no other work of the project is leased.
    const held = leaseAll();
    expect(held.map((x) => x.task.key)).toEqual(["replan-1"]);
    orch.complete(
      held[0].executionId,
      completion(held[0].leaseToken, plan({ ...planTask("game"), dependsOn: ["scaffold"] }, { ...planTask("music"), dependsOn: ["game"] }, { ...planTask("docs"), role: "documentation-engineer" })),
    );

    const byKey = (k: string) => store.getTaskByKey(p.id, k)!;
    expect(byKey("scaffold").status).toBe("COMPLETED");
    for (const k of ["audio", "game", "documentation"]) {
      expect(byKey(k).status, k).toBe("CANCELLED");
      expect(byKey(k).blockedReason).toMatch(/replaced by replan-1/);
    }
    // The running execution is stopped.
    expect(orch.pendingCancellations()).toContain(audio.executionId);
    expect(store.getExecution(audio.executionId)!.status).toBe("cancelled");
    const hb = orch.heartbeat({ workerId: "w", resources: worker("w", []).resources!, runningExecutions: [audio.executionId], draining: false });
    expect(hb.cancel).toContain(audio.executionId);
    expect(orch.complete(audio.executionId, completion(audio.leaseToken, {})).reason).toMatch(/duplicate/);

    // New work: reused keys of replaced tasks get a distinct key, the completed dependency is kept.
    expect(liveWork(p.id)).toEqual(["docs", "game-n", "music"]);
    expect(byKey("game-n").dependencies).toEqual(["scaffold"]);
    expect(byKey("music").dependencies).toEqual(["game-n"]);
    // Running audio + game were stopped when the replan was requested (freeing slots), documentation when it applied.
    const replacedEvents = store.listEvents(p.id).filter((e) => e.type === "plan.replaced").map((e) => e.message);
    expect(replacedEvents).toEqual([expect.stringMatching(/^Replan replaced 1 open task\(s\): documentation/), expect.stringMatching(/^Replan requested: stopped 2 running task\(s\)/)]);
    expect(store.getProject(p.id)!.phase).toBe("IMPLEMENTATION");
    // The project progresses: new work is leased again.
    orch.advance(p.id);
    expect(leaseAll().map((x) => x.task.key)).toContain("game-n");
  });

  it("work is held only while a planning task is live; a blocked or cancelled plan releases the hold", () => {
    const p = inPlanning();
    const planning = store.getTaskByKey(p.id, "planning")!;
    store.createTask({ projectId: p.id, key: "extra", type: "implement", title: "extra", status: "READY", role: "backend-developer" });
    expect(leaseAll().map((x) => x.task.key)).toEqual(["planning"]); // planning itself stays leasable
    for (const status of ["BLOCKED", "CANCELLED"] as const) {
      store.updateTask(planning.id, { status, leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
      const extra = store.getTaskByKey(p.id, "extra")!;
      store.updateTask(extra.id, { status: "READY", leaseExecutionId: null, leaseToken: null, leaseExpiresAt: null, leaseWorkerId: null });
      expect(orch.lease("w", 4).map((x) => x.task.key), status).toEqual(["extra"]);
    }
  });

  it("a replan keeps approved work that is being merged; its integration still runs while planning is live", () => {
    const p = inPlanning();
    let [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("feat"), planTask("other"))));
    // feat: review approved, waiting for integration (TESTING) with its integrate task queued.
    const feat = store.getTaskByKey(p.id, "feat")!;
    store.updateTask(feat.id, { status: "TESTING" });
    orch.addTask(store.getProject(p.id)!, { key: "feat-int1", type: "integrate", title: "Integrate feat", priority: 80, input: { targetTaskId: feat.id, worktreeKey: "feat" } });
    store.updateProject(p.id, { counters: { ...store.getProject(p.id)!.counters, qualityCycles: 3, acceptanceCycles: 2 } });

    const replan = orch.replanProject(p.id, "change");
    // Hold: only the planner and the kept integration may run.
    const leased = leaseAll();
    expect(leased.map((x) => x.task.key).sort()).toEqual(["feat-int1", "replan-1"]);
    const integ = leased.find((x) => x.task.key === "feat-int1")!;
    l = leased.find((x) => x.task.key === "replan-1")!;

    // Kept work cannot be planned again under its key...
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("feat"))));
    expect(store.listExecutions({ taskId: replan.id, limit: 1 })[0].error).toMatch(/already used by COMPLETED \(or approved and merging\)/);
    // ...but new work may depend on it; a dependency on a key that never existed is dropped with a warning.
    store.updateTask(replan.id, { notBefore: 0 });
    l = leaseAll().find((x) => x.task.key === "replan-1")!;
    orch.complete(l.executionId, completion(l.leaseToken, plan({ ...planTask("level"), dependsOn: ["feat", "typo-key"] })));
    expect(store.getTaskByKey(p.id, "replan-1")!.status).toBe("COMPLETED");
    expect(store.getTaskByKey(p.id, "level")!.dependencies).toEqual(["feat"]);
    expect(store.listEvents(p.id).find((e) => e.type === "plan.dependency")!.message).toContain("level -> typo-key");
    expect(store.getTaskByKey(p.id, "other")!.status).toBe("CANCELLED");
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("TESTING");
    expect(store.getTaskByKey(p.id, "feat-int1")!.leaseExecutionId).toBe(integ.executionId);
    // Verification budgets restart from the current cycle, like a resume.
    const counters = store.getProject(p.id)!.counters;
    expect([counters.qualityBase, counters.acceptanceBase]).toEqual([3, 2]);

    // The kept integration finishes normally: no duplicate of feat is ever planned.
    orch.complete(integ.executionId, completion(integ.leaseToken, { status: "merged", sha: "abc123" }));
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("COMPLETED");
    orch.advance(p.id);
    expect(store.getTaskByKey(p.id, "level")!.status).toBe("READY");
  });

  /** feat approved and waiting for integration (TESTING) with feat-int1 queued, then a replan is requested and leased. */
  function keptSetup() {
    const p = inPlanning();
    orch.setWorkerLimit("w", 4);
    const [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("feat"), planTask("other"))));
    const feat = store.getTaskByKey(p.id, "feat")!;
    store.updateTask(feat.id, { status: "TESTING" });
    orch.addTask(store.getProject(p.id)!, { key: "feat-int1", type: "integrate", title: "Integrate feat", priority: 80, input: { targetTaskId: feat.id, worktreeKey: "feat" } });
    orch.replanProject(p.id, "change");
    const leased = leaseAll();
    expect(leased.map((x) => x.task.key).sort()).toEqual(["feat-int1", "replan-1"]);
    // The kept list shown to the planner is frozen into the replan task.
    expect(store.getTaskByKey(p.id, "replan-1")!.input.keptTargets).toEqual([feat.id]);
    return { p, feat, integ: leased.find((x) => x.task.key === "feat-int1")!, replan: leased.find((x) => x.task.key === "replan-1")! };
  }
  const leaseKey2 = (key: string) => {
    for (const t of store.listTasks(store.listProjects()[0].id)) if (t.notBefore) store.updateTask(t.id, { notBefore: 0 });
    orch.advance(store.listProjects()[0].id);
    const l = orch.lease("w", 4).find((x) => x.task.key === key);
    expect(l, `lease ${key}`).toBeTruthy();
    return l!;
  };

  it("a kept target whose merge conflicts during planning is still kept; dependants wait until it is completed", () => {
    const setup = keptSetup();
    const { p, feat, integ } = setup;
    let replan = setup.replan;
    // The integration conflicts; the conflict fix and the re-review run while planning is live.
    orch.complete(integ.executionId, completion(integ.leaseToken, { status: "conflict", conflicts: ["a.cs"] }));
    let l = leaseKey2("feat-cf1");
    orch.complete(l.executionId, completion(l.leaseToken, { summary: "resolved", filesChanged: ["a.cs"], testsAdded: [], incomplete: [], rootCause: null, notes: "" }));
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("REVIEW_REQUIRED");
    const review = leaseKey2("feat-review1"); // allowed by the lease hold: its target is frozen as kept

    // A failed replan attempt is retried: the kept list it was shown still contains feat (no longer TESTING).
    orch.complete(replan.executionId, completion(replan.leaseToken, plan(planTask("feat"))));
    replan = leaseKey2("replan-1");
    expect(store.getTaskByKey(p.id, "replan-1")!.input.keptTargets).toEqual([feat.id]);

    orch.complete(replan.executionId, completion(replan.leaseToken, plan({ ...planTask("level"), dependsOn: ["feat"] })));
    expect(store.getTaskByKey(p.id, "replan-1")!.status).toBe("COMPLETED");
    expect(store.getTaskByKey(p.id, "other")!.status).toBe("CANCELLED");
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("REVIEW_REQUIRED"); // not cancelled
    expect(store.getTaskByKey(p.id, "feat-review1")!.leaseExecutionId).toBe(review.executionId);
    orch.advance(p.id);
    expect(store.getTaskByKey(p.id, "level")!.status).toBe("PENDING"); // waits for feat

    // The chain finishes normally: approve -> integrate -> merged.
    orch.complete(review.executionId, completion(review.leaseToken, { approve: true, summary: "ok", findings: [] }));
    expect(store.getTaskByKey(p.id, "level")!.status).toBe("PENDING");
    l = leaseKey2("feat-int2");
    orch.complete(l.executionId, completion(l.leaseToken, { status: "merged", sha: "def456" }));
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("COMPLETED");
    expect(feat.id).toBe(store.getTaskByKey(p.id, "feat")!.id);
    orch.advance(p.id);
    expect(store.getTaskByKey(p.id, "level")!.status).toBe("READY");
  });

  it("a kept target whose integration blocks during planning stays BLOCKED (not cancelled) after the replan", () => {
    const { p, integ, replan } = keptSetup();
    let l = integ;
    for (let i = 0; i < 10 && store.getTaskByKey(p.id, "feat-int1")!.status !== "BLOCKED"; i++) {
      if (i > 0) l = leaseKey2("feat-int1");
      orch.complete(l.executionId, { ...completion(l.leaseToken, {}), status: "failed", failureClass: "implementation_bug", error: `merge failed ${i}` });
    }
    expect(store.getTaskByKey(p.id, "feat-int1")!.status).toBe("BLOCKED");
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("BLOCKED");
    orch.complete(replan.executionId, completion(replan.leaseToken, plan({ ...planTask("level"), dependsOn: ["feat"] })));
    expect(store.getTaskByKey(p.id, "replan-1")!.status).toBe("COMPLETED");
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("BLOCKED");
    expect(store.getTaskByKey(p.id, "feat-int1")!.status).toBe("BLOCKED");
    expect(store.getTaskByKey(p.id, "other")!.status).toBe("CANCELLED");
  });

  it("requesting a replan stops replaceable running work at once; a cancelled replan blocks the project with a reason", () => {
    const p = inPlanning();
    let [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("a"))));
    orch.advance(p.id);
    const running = leaseAll().find((x) => x.task.key === "a")!;
    const replan = orch.replanProject(p.id, "stop");
    const a = store.getTaskByKey(p.id, "a")!;
    expect(a.status).toBe("CANCELLED");
    expect(a.blockedReason).toMatch(/stopped when the replan was requested/);
    expect(store.getExecution(running.executionId)!.status).toBe("cancelled");
    // The late result is ignored and its cancel request is cleaned up.
    expect(orch.complete(running.executionId, completion(running.leaseToken, {})).reason).toMatch(/duplicate/);
    expect(orch.pendingCancellations()).not.toContain(running.executionId);

    orch.cancelTask(replan.id);
    const proj = store.getProject(p.id)!;
    expect(proj.status).toBe("blocked");
    expect(proj.blocker).toMatch(/was cancelled and no plan is pending; use Replan/);
  });

  it("rejects plans that depend on replaced tasks, reuse completed keys or repeat keys (planner retries)", () => {
    const p = inPlanning();
    let [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold"), planTask("game"))));
    store.updateTask(store.getTaskByKey(p.id, "scaffold")!.id, { status: "COMPLETED" });
    const replan = orch.replanProject(p.id, "again");
    const attempt = (out: Record<string, unknown>) => {
      store.updateTask(replan.id, { status: "READY", notBefore: 0, attempts: 0 });
      const lease = leaseAll().find((x) => x.task.key === replan.key)!;
      orch.complete(lease.executionId, completion(lease.leaseToken, out));
      const t = store.getTaskByKey(p.id, replan.key)!;
      expect(t.status).toBe("RETRYING");
      return store.listExecutions({ taskId: replan.id, limit: 1 })[0].error ?? "";
    };
    expect(attempt(plan({ ...planTask("level"), dependsOn: ["game"] }))).toMatch(/Invalid dependencies: level -> game/);
    expect(attempt(plan(planTask("scaffold")))).toMatch(/already used by COMPLETED/);
    expect(attempt(plan(planTask("level"), planTask("level")))).toMatch(/Duplicate task keys/);
    expect(attempt(plan({ ...planTask("level"), dependsOn: ["level"] }))).toMatch(/never on itself/);
    // Nothing was replaced or created by the rejected attempts.
    expect(store.getTaskByKey(p.id, "game")!.status).not.toBe("CANCELLED");
    expect(liveWork(p.id)).toEqual(["documentation", "game"]);
  });

  it("a non-replan plan is not applied when another plan already scheduled work", () => {
    const p = inPlanning();
    let [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold"))));
    const before = workKeys(p.id);
    expect(before).toContain("scaffold");
    store.updateProject(p.id, { phase: "PLANNING" });
    orch.addTask(store.getProject(p.id)!, { key: "planning-again", type: "planning", title: "plan again", priority: 99 });
    orch.advance(p.id);
    l = leaseAll().find((x) => x.task.key === "planning-again")!;
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold"), planTask("extra"))));
    expect(workKeys(p.id)).toEqual(before);
    expect(store.getTaskByKey(p.id, "planning-again")!.status).toBe("CANCELLED");
    expect(store.getTaskByKey(p.id, "planning-again")!.blockedReason).toMatch(/already has/);
    // The stale plan was the only planning task: the project continues with the existing work.
    expect(store.getProject(p.id)!.phase).toBe("IMPLEMENTATION");
    expect(store.getProject(p.id)!.status).toBe("running");
  });

  it("planner priorities outside the band of agent-planned work are clamped, not rejected", () => {
    const p = inPlanning();
    const [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan({ ...planTask("urgent"), priority: 500 }, { ...planTask("never"), priority: -3 }, { ...planTask("normal"), priority: 50 })));
    expect(store.getTaskByKey(p.id, "urgent")!.priority).toBe(100);
    expect(store.getTaskByKey(p.id, "never")!.priority).toBe(1);
    expect(store.getTaskByKey(p.id, "normal")!.priority).toBe(50);
  });

  it("plan capabilities are normalised to the worker vocabulary and dropped strings are reported", () => {
    const p = inPlanning();
    const [l] = leaseAll();
    orch.complete(l.executionId, completion(l.leaseToken, plan(planTask("scaffold", ["unity-editor", "shell", "network-download", "image-review"]))));
    expect(store.getTaskByKey(p.id, "scaffold")!.requiredCaps).toEqual(["unity"]);
    const ev = store.listEvents(p.id).filter((e) => e.type === "capabilities.normalized");
    expect(ev).toHaveLength(1);
    expect(ev[0].message).toContain("network-download");
    expect(ev[0].message).not.toContain("unity-editor");
  });

  it("a stored task whose requiredCaps is prose becomes schedulable on a worker offering the tool", () => {
    orch.registerWorker(worker("linux", ["git", "nodejs"]));
    orch.registerWorker(worker("mac", ["git", "nodejs", "unity"]));
    const p = newProject();
    store.updateTask(store.getTaskByKey(p.id, "bootstrap")!.id, { status: "CANCELLED" });
    store.createTask({
      projectId: p.id,
      key: "game",
      type: "implement",
      title: "game",
      status: "READY",
      role: "game-developer",
      requiredCaps: [
        "Unity 6000.3.29f1 editor at /Applications/Unity/Hub/Editor/6000.3.29f1 with a valid licence, run in batch mode",
        "Network access to packages.unity.com and the asset store",
        "shell",
      ],
    });
    expect(orch.lease("linux", 2)).toEqual([]);
    const waiting = store.listEvents(p.id).find((e) => e.type === "task.waiting");
    expect(waiting?.message).toContain("[unity]");
    expect(orch.lease("mac", 2).map((l) => l.task.key)).toContain("game");
  });
});

describe("resume, dependency guard and failure observability", () => {
  const report = { summary: "done", filesChanged: ["a.cs"], testsAdded: [], incomplete: [], rootCause: null, notes: "" };
  function implementing() {
    orch.registerWorker(worker("w", ["git", "nodejs"]));
    const p = newProject();
    for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "IMPLEMENTATION", homeWorkerId: "w", adapter: "unity" });
    return store.getProject(p.id)!;
  }

  it("resuming a blocked project re-queues blocked tasks as PENDING until their dependencies are done", () => {
    const p = implementing();
    orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold" });
    for (const k of ["spec-import", "core-economy"]) orch.addTask(p, { key: k, type: "implement", title: k, dependencies: ["scaffold"] });
    for (const t of store.listTasks(p.id)) if (t.type === "implement") store.updateTask(t.id, { status: "BLOCKED", blockedReason: "x" });
    store.updateProject(p.id, { status: "blocked", blocker: "scaffold blocked" });
    orch.resumeProject(p.id);
    expect(store.getTaskByKey(p.id, "scaffold")!.status).toBe("READY");
    expect(store.getTaskByKey(p.id, "spec-import")!.status).toBe("PENDING");
    expect(store.getTaskByKey(p.id, "core-economy")!.status).toBe("PENDING");
    expect(orch.lease("w", 4).map((l) => l.task.key)).toEqual(["scaffold"]);
  });

  it("never leases a task whose dependencies are not done, even if it is READY", () => {
    const p = implementing();
    orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold", status: "BLOCKED" });
    orch.addTask(p, { key: "spec-import", type: "implement", title: "spec", dependencies: ["scaffold"], status: "READY" });
    expect(orch.lease("w", 4).map((l) => l.task.key)).toEqual([]);
    expect(store.getTaskByKey(p.id, "spec-import")!.status).toBe("PENDING");
    expect(store.listEvents(p.id).some((e) => e.type === "task.waiting" && e.message.includes("dependencies are not done"))).toBe(true);
  });

  it("records why a successful agent run was rejected on the execution and shows it to the retry", () => {
    const p = implementing();
    orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold", status: "READY" });
    const [l] = orch.lease("w", 1);
    orch.complete(l.executionId, { ...completion(l.leaseToken, { ...report, incomplete: ["lint never run"] }) });
    const ex = store.getExecution(l.executionId)!;
    expect(ex.status).toBe("failed");
    expect(ex.failureClass).toBe("implementation_bug");
    expect(ex.error).toContain("Implementation reported incomplete items: lint never run");
    expect(ex.fingerprint).toBeTruthy();
    expect(store.listEvents(p.id).find((e) => e.type === "task.retry")!.message).toContain("lint never run");
    // The next attempt's prompt carries the reason.
    store.updateTask(l.task.id, { notBefore: 0 });
    const [l2] = orch.lease("w", 1);
    expect(l2.agent!.prompt).toContain("lint never run");
    // A provider failure is recorded once (no double recording).
    orch.complete(l2.executionId, { ...completion(l2.leaseToken, {}), status: "failed", failureClass: "provider_failure", error: "boom" });
    expect(store.getExecution(l2.executionId)!.error).toBe("boom");
  });

  it("engine checks the agent could not run are not failures when listed as verificationPending", () => {
    const p = implementing();
    orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold", status: "READY" });
    const [l] = orch.lease("w", 1);
    orch.complete(l.executionId, {
      ...completion(l.leaseToken, { ...report, verificationPending: ["EditMode tests (Unity editor runs outside the sandbox)"] }),
      gates: [{ gate: "unit_tests", status: "passed", summary: "18/18" }],
    });
    expect(store.getTaskByKey(p.id, "scaffold")!.status).toBe("REVIEW_REQUIRED");
    expect(store.getExecution(l.executionId)!.status).toBe("succeeded");
    expect(store.listEvents(p.id).find((e) => e.type === "verification.studio")!.message).toContain("unit_tests:passed");
    // Outputs that predate the field still parse.
    orch.addTask(p, { key: "other", type: "implement", title: "Other", status: "READY" });
    const [l2] = orch.lease("w", 2).filter((x) => x.task.key === "other");
    orch.complete(l2.executionId, completion(l2.leaseToken, report));
    expect(store.getTaskByKey(p.id, "other")!.status).toBe("REVIEW_REQUIRED");
  });
});

describe("user decisions, studio git mechanics and delivery approval", () => {
  const report = { summary: "done", filesChanged: ["a.js"], testsAdded: [], incomplete: [], rootCause: null, notes: "", verificationPending: [] };
  function implementing(settings: Record<string, unknown> = {}) {
    orch.registerWorker(worker("w", ["git", "nodejs"]));
    const p = newProject(settings);
    for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "IMPLEMENTATION", homeWorkerId: "w", adapter: "nodejs" });
    return store.getProject(p.id)!;
  }

  it("does not start a quality cycle when only review-repair helpers completed", () => {
    const p = implementing();
    const scaffold = orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold" });
    store.updateTask(scaffold.id, { status: "BLOCKED", blockedReason: "review still blocking", input: { ...scaffold.input, replanned: true } });
    for (const k of ["scaffold-fix1", "scaffold-fix2"]) {
      const fix = orch.addTask(p, { key: k, type: "repair", title: k, input: { targetTaskId: scaffold.id } });
      store.updateTask(fix.id, { status: "COMPLETED" });
    }
    orch.advance(p.id);
    const after = store.getProject(p.id)!;
    expect(after.status).toBe("blocked");
    expect(after.blocker).toBe("No implementation task could be completed.");
    expect(store.listTasks(p.id).some((t) => t.type === "quality")).toBe(false);
  });

  it("a repair that needs the user's decision blocks its target at once instead of burning cycles", () => {
    const p = implementing();
    const scaffold = orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold" });
    store.updateTask(scaffold.id, { status: "REVIEW_REQUIRED" });
    orch.addTask(p, { key: "scaffold-fix1", type: "repair", title: "fix", status: "READY", input: { targetTaskId: scaffold.id, findings: [] } });
    const [l] = orch.lease("w", 1);
    expect(l.task.key).toBe("scaffold-fix1");
    expect(l.agent!.prompt).toContain("needsUserDecision");
    expect(l.agent!.prompt).toContain("studio/* branches are infrastructure");
    orch.complete(l.executionId, { ...completion(l.leaseToken, { ...report, needsUserDecision: ["May the scaffold commit be kept although the assignment says not to commit?"] }), commit: null });

    const t = store.getTaskByKey(p.id, "scaffold")!;
    expect(t.status).toBe("BLOCKED");
    expect(t.blockedReason).toMatch(/^Needs your decision: May the scaffold commit/);
    expect(store.getTaskByKey(p.id, "scaffold-fix1")!.status).toBe("COMPLETED");
    expect(store.listEvents(p.id).find((e) => e.type === "task.decision_needed")!.level).toBe("decision");
    expect(store.listTasks(p.id).filter((x) => x.type === "repair")).toHaveLength(1); // no further repair cycle

    orch.advance(p.id);
    const blocked = store.getProject(p.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.blocker).toMatch(/^Needs your decision: scaffold: May the scaffold commit/);
    expect(blocked.counters.replans ?? 0).toBe(0); // no automatic replan for a question only the user can answer

    orch.resumeProject(p.id);
    const resumed = store.getTaskByKey(p.id, "scaffold")!;
    expect(resumed.status).toBe("READY");
    expect(resumed.input.decisionNeeded).toBeNull();
  });

  it("delivery waits for approval before main changes and completes after approve-delivery", () => {
    const p = implementing({ deliveryRequiresApproval: true });
    store.updateProject(p.id, { phase: "DELIVERY" });
    orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY" });
    expect(() => orch.approveDelivery(p.id)).toThrow(/not waiting/);

    const [l] = orch.lease("w", 1);
    expect(l.task.input.holdMain).toBe(true);
    orch.complete(l.executionId, completion(l.leaseToken, { fastForwarded: false, heldForApproval: true, head: "abc" }));
    let now = store.getProject(p.id)!;
    expect(now.status).toBe("running");
    expect(now.phase).toBe("DELIVERY");
    expect(now.counters.awaitingDeliveryApproval).toBeGreaterThan(0);
    expect(store.listEvents(p.id).filter((e) => e.type === "delivery.awaiting_approval")).toHaveLength(1);
    orch.advance(p.id); // stays waiting, no duplicate event
    expect(store.listEvents(p.id).filter((e) => e.type === "delivery.awaiting_approval")).toHaveLength(1);

    orch.approveDelivery(p.id);
    expect(() => orch.approveDelivery(p.id)).toThrow(/not waiting/);
    const [l2] = orch.lease("w", 1);
    expect(l2.task.key).toBe("deliver-approved");
    expect(l2.task.input.holdMain).toBe(false);
    orch.complete(l2.executionId, completion(l2.leaseToken, { fastForwarded: true, heldForApproval: false, head: "abc" }));
    now = store.getProject(p.id)!;
    expect(now.status).toBe("completed");
  });

  it("each delivery round needs its own approval (resume clears an earlier approval)", () => {
    const p = implementing({ deliveryRequiresApproval: true });
    const core = orch.addTask(p, { key: "core", type: "implement", title: "Core" });
    store.updateTask(core.id, { status: "COMPLETED" }); // integrated work exists
    store.updateProject(p.id, { phase: "DELIVERY" });
    orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY" });
    const [l] = orch.lease("w", 1);
    orch.complete(l.executionId, completion(l.leaseToken, { fastForwarded: false, heldForApproval: true }));
    orch.approveDelivery(p.id);
    const [l2] = orch.lease("w", 1);
    expect(l2.task.key).toBe("deliver-approved");
    orch.complete(l2.executionId, { ...completion(l2.leaseToken, {}), status: "failed", failureClass: "environment_failure", error: "main is dirty" });
    expect(store.getProject(p.id)!.status).toBe("blocked");
    orch.resumeProject(p.id);
    expect(store.getProject(p.id)!.status).toBe("running");
    expect(store.getProject(p.id)!.counters.deliveryApprovedAt).toBe(0);
    // The repaired project reaches a new delivery round: main is held again.
    store.updateProject(p.id, { phase: "DELIVERY" });
    orch.addTask(store.getProject(p.id)!, { key: "deliver-2", type: "deliver", title: "Deliver", status: "READY" });
    const [l3] = orch.lease("w", 1);
    expect(l3.task.key).toBe("deliver-2");
    expect(l3.task.input.holdMain).toBe(true);
  });

  it("a manual retry clears a pending user decision", () => {
    const p = implementing();
    const t = orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold" });
    store.updateTask(t.id, { status: "BLOCKED", blockedReason: "Needs your decision: x", input: { ...t.input, decisionNeeded: "x" } });
    orch.retryTask(t.id);
    expect(store.getTask(t.id)!.input.decisionNeeded).toBeNull();
    expect(store.getTask(t.id)!.status).not.toBe("BLOCKED");
  });

  it("a saved session that cannot be resumed is forgotten: no cooldown, no attempt, fresh session next", () => {
    const p = implementing();
    orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold", status: "READY", input: { resume: { provider: "fake", sessionId: "3f605e7a" } } });
    const [l] = orch.lease("w", 1);
    expect(l.agent!.resumeSessionId).toBe("3f605e7a");
    orch.complete(l.executionId, {
      ...completion(l.leaseToken, {}),
      status: "failed",
      failureClass: "provider_failure", // what a worker with older code reports
      error: "No conversation found with session ID: 3f605e7a\nerror_during_execution\nexit 1",
      commit: null,
    });
    const t = store.getTaskByKey(p.id, "scaffold")!;
    expect(t.status).toBe("READY");
    expect(t.input.resume).toBeUndefined();
    expect(t.attempts).toBe(0);
    expect(store.providerCooldowns().filter((c) => c.cooldownUntil > Date.now())).toHaveLength(0);
    expect(store.listEvents(p.id).some((e) => e.type === "provider.fallback")).toBe(false);
    store.updateTask(t.id, { notBefore: 0 });
    const [l2] = orch.lease("w", 1);
    expect(l2.agent!.resumeSessionId).toBeNull();
  });

  it("only the explicit class forgets a session: app texts like 'Session not found' are normal failures", () => {
    const p = implementing();
    orch.addTask(p, { key: "auth", type: "implement", title: "Auth", status: "READY", input: { resume: { provider: "fake", sessionId: "s1" } } });
    const [l] = orch.lease("w", 1);
    orch.complete(l.executionId, {
      ...completion(l.leaseToken, {}),
      status: "failed",
      failureClass: "implementation_bug",
      error: "Studio validation failed: GET /api/me → 404 Session not found; no session cookie found",
      commit: null,
    });
    const t = store.getTaskByKey(p.id, "auth")!;
    expect(t.status).toBe("RETRYING");
    expect(t.attempts).toBe(1); // counted
    expect(store.listEvents(p.id).some((e) => e.message.includes("could not be resumed"))).toBe(false);

    // The explicit worker class works without the old Claude wording.
    orch.addTask(p, { key: "ui", type: "implement", title: "UI", status: "READY", input: { resume: { provider: "fake", sessionId: "s2" } } });
    const [l2] = orch.lease("w", 2).filter((x) => x.task.key === "ui");
    orch.complete(l2.executionId, { ...completion(l2.leaseToken, {}), status: "failed", failureClass: "session_not_found", error: "resume failed", commit: null });
    const u = store.getTaskByKey(p.id, "ui")!;
    expect(u.status).toBe("READY");
    expect(u.input.resume).toBeUndefined();
    expect(u.attempts).toBe(0);
  });

  it("a transient environment failure is retried on the same worker without charging an attempt (at most 3 times)", () => {
    const p = implementing();
    orch.addTask(p, { key: "missions", type: "implement", title: "Missions", status: "READY" });
    const err = "studio validation failed: build blocked\n### build: build: transient environment failure: the C# compiler server could not open Unity's response files";
    for (let i = 1; i <= 4; i++) {
      const t0 = store.getTaskByKey(p.id, "missions")!;
      store.updateTask(t0.id, { status: "READY", notBefore: 0 });
      const [l] = orch.lease("w", 1);
      orch.complete(l.executionId, { ...completion(l.leaseToken, {}), status: "failed", failureClass: "environment_failure", error: err });
      const t = store.getTaskByKey(p.id, "missions")!;
      if (i <= 3) {
        expect(t.status).toBe("RETRYING");
        expect(t.attempts).toBe(0);
        expect(t.input.transientEnvRetries).toBe(i);
        expect(t.input.excludeWorkers).toBeUndefined();
      } else {
        expect(t.status).toBe("BLOCKED"); // only worker, budget spent: the normal environment handling
      }
    }
  });

  it("without the setting delivery does not hold main", () => {
    const p = implementing();
    store.updateProject(p.id, { phase: "DELIVERY" });
    orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY" });
    const [l] = orch.lease("w", 1);
    expect(l.task.input.holdMain).toBe(false);
  });

  it("analysis maps 'do not commit until I say' to deliveryRequiresApproval (enable only)", () => {
    orch.registerWorker(worker("w", ["git", "nodejs"]));
    const p = newProject();
    const [b] = orch.lease("w", 1);
    orch.complete(b.executionId, completion(b.leaseToken, { repoPath: "/repo", adapter: "nodejs" }));
    const [a] = orch.lease("w", 1);
    expect(a.task.type).toBe("analysis");
    expect(a.agent!.prompt).toContain("deliveryRequiresApproval");
    expect(a.agent!.prompt).toContain("Never write acceptance criteria about studio branch history");
    orch.complete(
      a.executionId,
      completion(a.leaseToken, {
        productSummary: "x",
        projectType: "library",
        targetPlatforms: [],
        requirements: [{ id: "R1", text: "r", priority: "must" }],
        acceptanceCriteria: [{ id: "AC1", text: "a", requirementIds: ["R1"], verification: "unit-test", mandatory: true }],
        assumptions: [],
        openQuestions: [],
        risks: [],
        productSpecificationMarkdown: "# x",
        deliveryRequiresApproval: true,
      }),
    );
    expect(store.getProject(p.id)!.settings.deliveryRequiresApproval).toBe(true);
    expect(store.listEvents(p.id).some((e) => e.type === "decision.delivery")).toBe(true);
    expect(store.listDocs(p.id).some((d) => d.path.startsWith("decisions/"))).toBe(true);
  });

  it("edits a task's acceptance criteria only while it is not running", () => {
    const p = implementing();
    const t = orch.addTask(p, { key: "scaffold", type: "implement", title: "Scaffold", status: "READY", acceptanceCriteria: ["git history contains only c80bcb1"] });
    const review = orch.addTask(p, { key: "scaffold-review1", type: "review", title: "Review", status: "PENDING", acceptanceCriteria: t.acceptanceCriteria, input: { targetTaskId: t.id } });
    const done = orch.addTask(p, { key: "scaffold-review0", type: "review", title: "Old review", status: "COMPLETED", acceptanceCriteria: t.acceptanceCriteria, input: { targetTaskId: t.id } });
    expect(orch.updateTaskCriteria(t.id, ["project builds"]).acceptanceCriteria).toEqual(["project builds"]);
    expect(store.getTask(review.id)!.acceptanceCriteria).toEqual(["project builds"]);
    expect(store.getTask(done.id)!.acceptanceCriteria).toEqual(["git history contains only c80bcb1"]);
    orch.cancelTask(review.id);
    orch.lease("w", 1);
    expect(() => orch.updateTaskCriteria(t.id, ["x"])).toThrow(/running/);
  });

  it("edits the priority of an unfinished implement/docs task (clamped); pending follow-ups move with it", () => {
    const p = implementing();
    const t = orch.addTask(p, { key: "feature", type: "implement", title: "Feature", status: "REVIEW_REQUIRED", priority: 50 });
    const review = orch.addTask(p, { key: "feature-review1", type: "review", title: "Review", status: "READY", priority: 70, input: { targetTaskId: t.id } });
    const oldReview = orch.addTask(p, { key: "feature-review0", type: "review", title: "Old review", status: "COMPLETED", priority: 70, input: { targetTaskId: t.id } });
    const blockedFix = orch.addTask(p, { key: "feature-fix1", type: "repair", title: "Fix", status: "BLOCKED", priority: 55, input: { targetTaskId: t.id } });
    expect(orch.updateTaskPriority(t.id, 80).priority).toBe(80);
    expect(store.getTask(review.id)!.priority).toBe(100); // target + 20 kept
    expect(store.getTask(blockedFix.id)!.priority).toBe(85); // a blocked follow-up runs again after a resume: moves too
    expect(store.getTask(oldReview.id)!.priority).toBe(70); // finished follow-ups are history
    expect(orch.updateTaskPriority(t.id, 1000).priority).toBe(100);
    expect(orch.updateTaskPriority(t.id, -5).priority).toBe(1);
    expect(store.listEvents(p.id).filter((e) => e.type === "task.updated" && e.message.includes("priority")).map((e) => e.message).reverse()).toEqual([
      "feature: priority 50 -> 80",
      "feature: priority 80 -> 100",
      "feature: priority 100 -> 1",
    ]);
    // Finished tasks and system tasks (fixed priorities) cannot be changed.
    store.updateTask(t.id, { status: "COMPLETED" });
    expect(() => orch.updateTaskPriority(t.id, 60)).toThrow(/COMPLETED/);
    expect(() => orch.updateTaskPriority(review.id, 60)).toThrow(/fixed priority/);
  });
});
