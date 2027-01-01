import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import { buildRuntimeContext } from "@aicrew/agent-runtime";
import { ensureConfigFile, inputAttachmentNameProblem, loadConfig, sanitizeAttachmentName, uniqueAttachmentName, type LeasedTask, type WorkerRegistration } from "@aicrew/shared";
import { userInputsText } from "../../packages/orchestrator/src/prompts.ts";
import { startControlPlane } from "@aicrew/control-plane";

/**
 * "Add input": user inputs for a running or finished project are stored in project memory at once,
 * triaged one at a time by an agent, and applied without cancelling valid work.
 */
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;
let store: Store;
let orch: Orchestrator;

const worker = (id: string): WorkerRegistration => ({
  workerId: id,
  platform: "darwin",
  architecture: "arm64",
  memoryGB: 16,
  capabilities: ["git", "nodejs"],
  maxConcurrentAgents: 8,
  providers: [{ id: "fake", installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } }],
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

const planTask = (key: string, dependsOn: string[] = []) => ({ key, title: `Task ${key}`, description: `Do ${key}`, role: "backend-developer", acceptanceCriteria: [`${key} works`], dependsOn, priority: 50, requiredCapabilities: [], complexity: "standard", skills: [] });
const triage = (decision: string, extra: Record<string, unknown> = {}) => ({ decision, summary: `decided ${decision}`, tasks: null, criteria: null, question: null, ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-inputs-"));
  store = new Store(join(dir, "db.sqlite"));
  orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 60_000 });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A project whose first plan was applied: core (running), ui (pending on core), all set-up tasks completed. */
function implementing(settings: Record<string, unknown> = {}) {
  orch.registerWorker(worker("w"));
  const p = orch.createProject({ name: "p", assignment: "Build a board", settings: { providerPreferences: ["fake"], maxParallelTasks: 8, ...settings } });
  for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
  const proj = store.updateProject(p.id, { phase: "IMPLEMENTATION", homeWorkerId: "w", adapter: "nodejs" });
  orch.addTask(proj, { key: "planning", type: "planning", title: "plan", status: "COMPLETED" });
  orch.addTask(proj, { key: "core", type: "implement", title: "Core", acceptanceCriteria: ["core works"] });
  orch.addTask(proj, { key: "ui", type: "implement", title: "UI", dependencies: ["core"], acceptanceCriteria: ["ui works"] });
  orch.advance(p.id);
  return store.getProject(p.id)!;
}
const task = (projectId: string, key: string) => store.getTaskByKey(projectId, key)!;
const leaseKey = (key: string) => {
  for (const t of store.listTasksByStatus(["READY", "RETRYING"])) if (t.notBefore) store.updateTask(t.id, { notBefore: 0, status: "READY" });
  const ls = orch.lease("w", 8);
  const l = ls.find((x) => x.task.key === key);
  expect(l, `lease ${key} (got ${ls.map((x) => x.task.key).join(",")})`).toBeTruthy();
  return l!;
};
const inputs = (projectId: string) => store.listInputs(projectId);

describe("user inputs: memory and prompts", () => {
  it("persists every input to project memory at once and shows it (newest first) to later agents", () => {
    const p = implementing();
    const rec = orch.addInput(p.id, { text: "Also export the board as CSV.", attachments: [{ name: "export-spec.md", content: "# CSV export\n\nColumns: id,title,status" }] });
    expect(rec.seq).toBe(1);
    expect(rec.status).toBe("pending");
    expect(rec.attachments).toEqual([{ name: "export-spec.md", size: Buffer.byteLength("# CSV export\n\nColumns: id,title,status"), path: "inputs/input-1/export-spec.md" }]);
    const req = orch.memory.get(p.id, "requirements.md")!;
    expect(req).toContain("# Original assignment");
    expect(req).toMatch(/## User input 1 \(\d{4}-\d\d-\d\dT[\d:.]+Z\)\n\nAlso export the board as CSV\./);
    expect(req).toContain("`inputs/input-1/export-spec.md`");
    expect(orch.memory.get(p.id, "inputs/input-1/export-spec.md")).toContain("Columns: id,title,status");
    expect(orch.memory.get(p.id, "inputs.md")).toContain("Status: pending");
    expect(store.listEvents(p.id).some((e) => e.type === "project.input.received")).toBe(true);

    // A rewrite of requirements.md (as the analysis does) keeps the input sections, once.
    orch.memory.put(p.id, "requirements.md", "# Requirements\n\nR1 ...\n");
    orch.addInput(p.id, { text: "Second input." });
    const req2 = orch.memory.get(p.id, "requirements.md")!;
    expect(req2.startsWith("# Requirements")).toBe(true);
    expect(req2.match(/## User input 1 /g)).toHaveLength(1);
    expect(req2).toContain("## User input 2 (");

    // Every later agent sees the inputs (and attachment contents) in its prompt.
    const l = leaseKey("core");
    expect(l.agent!.prompt).toContain("User inputs added after the assignment");
    expect(l.agent!.prompt).toContain("Also export the board as CSV.");
    expect(l.agent!.prompt).toContain("Columns: id,title,status");
    expect(l.agent!.prompt.indexOf("User input 2")).toBeLessThan(l.agent!.prompt.indexOf("User input 1"));
  });

  it("prioritises the most recent inputs when they do not all fit the prompt budget", () => {
    const p = implementing();
    for (let i = 1; i <= 8; i++) orch.addInput(p.id, { text: `Input number ${i}. ${"x".repeat(5000)}` });
    const prompt = leaseKey("core").agent!.prompt;
    expect(prompt).toContain("Input number 8.");
    expect(prompt).toContain("Input number 7.");
    expect(prompt).not.toContain("Input number 1.");
    expect(prompt).toMatch(/Older inputs #1, #2.* are omitted here/);
  });
});

describe("user inputs: triage", () => {
  it("add_tasks adds work without cancelling running or pending tasks; unknown deps are dropped with a warning", () => {
    const p = implementing();
    const core = leaseKey("core"); // running
    orch.addInput(p.id, { text: "Add a CSV export." });
    const tri = task(p.id, "input-1-triage");
    expect(tri.type).toBe("input-triage");
    expect(tri.role).toBeNull();
    const l = leaseKey("input-1-triage");
    expect(l.agent!.prompt).toContain("## User input to triage");
    expect(l.agent!.prompt).toContain("Add a CSV export.");
    expect(l.agent!.prompt).toContain("Current task graph");
    expect(l.agent!.prompt).toMatch(/HARD LIMIT: unfinished planned tasks plus the tasks you add may not exceed 24 \(currently 2 unfinished/);
    expect(inputs(p.id)[0].status).toBe("triaging");
    expect(l.agent!.outputSchema).toBeTruthy();

    orch.complete(l.executionId, completion(l.leaseToken, triage("add_tasks", { tasks: [planTask("export", ["core", "ghost"]), planTask("export-docs", ["export"])] })));
    expect(task(p.id, "input-1-triage").status).toBe("COMPLETED");
    expect(task(p.id, "export").dependencies).toEqual(["core"]);
    expect(task(p.id, "export-docs").dependencies).toEqual(["export"]);
    expect(task(p.id, "export").acceptanceCriteria).toEqual(["export works"]);
    // Nothing existing was cancelled or stopped.
    expect(task(p.id, "core").status).toBe("QUEUED");
    expect(task(p.id, "core").leaseExecutionId).toBe(core.executionId);
    expect(task(p.id, "ui").status).toBe("PENDING");
    expect(orch.pendingCancellations()).toEqual([]);
    const [i] = inputs(p.id);
    expect(i.status).toBe("applied");
    expect(i.decision).toBe("add_tasks");
    expect(i.taskKeys).toEqual(["export", "export-docs"]);
    const types = store.listEvents(p.id).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["project.input.received", "project.input.triaged", "project.input.applied", "plan.dependency"]));
    expect(store.listEvents(p.id).find((e) => e.type === "plan.dependency")!.message).toContain("export -> ghost");
    expect(orch.memory.get(p.id, "inputs.md")).toContain("decision: add_tasks");
  });

  it("add_tasks implements a user request: its priority is lifted to the user-request floor (never behind planned work)", () => {
    const p = implementing();
    store.updateTask(task(p.id, "core").id, { priority: 75 });
    store.updateTask(task(p.id, "ui").id, { priority: 90 }); // highest unfinished planned priority
    const done = orch.addTask(p, { key: "finished", type: "implement", title: "Finished", status: "COMPLETED", priority: 99 });
    expect(done.status).toBe("COMPLETED");
    orch.addInput(p.id, { text: "Add a CSV export." });
    const l = leaseKey("input-1-triage");
    expect(l.agent!.prompt).toMatch(/`priority` is the relative importance on a scale of 1-100/);
    expect(l.agent!.prompt).toContain("raises their priority to at least 80");
    orch.complete(l.executionId, completion(l.leaseToken, triage("add_tasks", { tasks: [{ ...planTask("export"), priority: 2 }, { ...planTask("export-all"), priority: 400 }] })));
    expect(task(p.id, "export").priority).toBe(90); // max(80, unfinished planned 75/90); completed 99 ignored
    expect(task(p.id, "export-all").priority).toBe(100); // above the floor: kept, clamped to the band
    expect(store.listEvents(p.id).find((e) => e.type === "task.priority")!.message).toContain("export 2 -> 90");

    // Without higher planned work the floor is the "user-requested" band value.
    const q = implementing();
    orch.addInput(q.id, { text: "Dark mode." });
    const l2 = leaseKey("input-1-triage");
    orch.complete(l2.executionId, completion(l2.leaseToken, triage("add_tasks", { tasks: [{ ...planTask("dark"), priority: 20 }] })));
    expect(task(q.id, "dark").priority).toBe(80);
  });

  it("add_tasks also lifts unfinished prerequisites of the requested work to the floor", () => {
    const p = implementing();
    // ui (pending) depends on core (pending here); base is an unrelated, higher planned task.
    store.updateTask(task(p.id, "core").id, { priority: 10 });
    store.updateTask(task(p.id, "ui").id, { priority: 30 });
    const other = orch.addTask(p, { key: "other", type: "implement", title: "Other", priority: 85 });
    const done = orch.addTask(p, { key: "done", type: "implement", title: "Done", status: "COMPLETED", priority: 5 });
    orch.addInput(p.id, { text: "Export the UI state." });
    const l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("add_tasks", { tasks: [planTask("export", ["ui", "done"])] })));
    expect(task(p.id, "export").priority).toBe(85);
    expect(task(p.id, "ui").priority).toBe(85);
    expect(task(p.id, "core").priority).toBe(85); // transitive prerequisite
    expect(store.getTask(other.id)!.priority).toBe(85);
    expect(store.getTask(done.id)!.priority).toBe(5); // completed work untouched
    const ev = store.listEvents(p.id).find((e) => e.type === "task.priority" && e.message.includes("prerequisite"))!;
    expect(ev.message).toContain("ui 30 -> 85");
    expect(ev.message).toContain("core 10 -> 85");
  });

  it("validates added task keys and dependencies (agent retries) and fails clearly above maxTasks", () => {
    const p = implementing({ autonomy: { maxTasks: 3, maxTaskAttempts: 6 } });
    store.updateTask(task(p.id, "planning").id, { status: "COMPLETED" });
    const old = orch.addTask(p, { key: "old", type: "implement", title: "Old" });
    store.updateTask(old.id, { status: "CANCELLED" });
    orch.addInput(p.id, { text: "More work." });
    const retry = (out: Record<string, unknown>, pattern: RegExp) => {
      const l = leaseKey("input-1-triage");
      orch.complete(l.executionId, completion(l.leaseToken, out));
      const t = task(p.id, "input-1-triage");
      expect(t.status).toBe("RETRYING");
      expect(store.getExecution(l.executionId)!.error).toMatch(pattern);
    };
    retry(triage("add_tasks", { tasks: [planTask("planning")] }), /already used by existing tasks/); // completed key
    retry(triage("add_tasks", { tasks: [planTask("ui")] }), /already used by existing tasks/); // unfinished key
    retry(triage("add_tasks", { tasks: [planTask("a"), planTask("a")] }), /Duplicate task keys/);
    retry(triage("add_tasks", { tasks: [planTask("x", ["old"])] }), /Invalid dependencies: x -> old/); // cancelled dependency
    expect(inputs(p.id)[0].status).toBe("triaging");

    // 2 unfinished tasks + 2 new > maxTasks 3: no retry, a clear failure; running work is untouched.
    const l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("add_tasks", { tasks: [planTask("x"), planTask("y")] })));
    const t = task(p.id, "input-1-triage");
    expect(t.status).toBe("BLOCKED");
    expect(t.blockedReason).toMatch(/exceed the project's task limit \(maxTasks 3; 2 unfinished/);
    const [i] = inputs(p.id);
    expect(i.status).toBe("failed");
    expect(i.error).toMatch(/Raise "Max tasks"/);
    expect(store.getTaskByKey(p.id, "x")).toBeUndefined();
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("running");

    // A cancelled key may be reused (it gets a distinct key).
    orch.addInput(p.id, { text: "One task." });
    const l2 = leaseKey("input-2-triage");
    orch.complete(l2.executionId, completion(l2.leaseToken, triage("add_tasks", { tasks: [planTask("old")] })));
    expect(inputs(p.id)[1].taskKeys).toEqual(["old-n"]);
  });

  it("update_criteria changes project criteria and unfinished task criteria, never completed ones", () => {
    const p = implementing();
    store.replaceCriteria(p.id, [{ id: "AC1", text: "Board shows tasks", requirementIds: [], verification: "e2e-test", mandatory: true }]);
    store.updateCriterion(p.id, "AC1", "verified", "ok");
    const done = orch.addTask(p, { key: "done", type: "implement", title: "Done", acceptanceCriteria: ["old"] });
    store.updateTask(done.id, { status: "COMPLETED" });
    orch.addInput(p.id, { text: "Tasks need due dates." });
    const l = leaseKey("input-1-triage");
    orch.complete(
      l.executionId,
      completion(
        l.leaseToken,
        triage("update_criteria", {
          criteria: {
            project: [
              { action: "update", id: "AC1", text: "Board shows tasks with due dates", mandatory: true, verification: "e2e-test" },
              { action: "add", id: null, text: "Overdue tasks are highlighted", mandatory: false, verification: "visual" },
            ],
            tasks: [
              { taskKey: "ui", acceptanceCriteria: ["ui works", "due dates shown"] },
              { taskKey: "done", acceptanceCriteria: ["changed"] },
            ],
          },
        }),
      ),
    );
    const criteria = store.listCriteria(p.id);
    expect(criteria.find((c) => c.id === "AC1")).toMatchObject({ text: "Board shows tasks with due dates", status: "unverified" });
    expect(criteria.find((c) => c.id === "IAC1")).toMatchObject({ text: "Overdue tasks are highlighted", mandatory: false });
    expect(task(p.id, "ui").acceptanceCriteria).toEqual(["ui works", "due dates shown"]);
    expect(task(p.id, "done").acceptanceCriteria).toEqual(["old"]);
    const [i] = inputs(p.id);
    expect(i.status).toBe("applied");
    expect(i.summary).toMatch(/not changed .*done \(COMPLETED\)/);
    expect(orch.memory.get(p.id, "acceptance-criteria.md")).toContain("due dates");
  });

  it("a replan decision goes through the replan path with the input as reason", () => {
    const p = implementing();
    const core = leaseKey("core");
    orch.addInput(p.id, { text: "Switch the whole app to a mobile-first design." });
    const l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("replan")));
    const replan = task(p.id, "replan-1");
    expect(replan.type).toBe("planning");
    expect(replan.input.reason).toBe("User input #1: Switch the whole app to a mobile-first design.");
    expect(store.getProject(p.id)!.phase).toBe("PLANNING");
    expect(orch.pendingCancellations()).toContain(core.executionId); // replaceable running work is stopped
    const [i] = inputs(p.id);
    expect(i).toMatchObject({ status: "applied", decision: "replan", taskKeys: ["replan-1"] });
  });

  it("needs_decision blocks the triage with the question; a new input supersedes it and is triaged", () => {
    const p = implementing();
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    orch.addInput(p.id, { text: "Make it dark." });
    let l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("needs_decision", { question: null })));
    expect(task(p.id, "input-1-triage").status).toBe("RETRYING"); // a question is required
    l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("needs_decision", { question: "Dark theme only, or a toggle?" })));
    const t = task(p.id, "input-1-triage");
    expect(t.status).toBe("BLOCKED");
    expect(t.input.decisionNeeded).toBe("Dark theme only, or a toggle?");
    expect(inputs(p.id)[0]).toMatchObject({ status: "needs_decision", question: "Dark theme only, or a toggle?" });
    // No other work left: the project asks the user instead of starting verification.
    orch.advance(p.id);
    const blocked = store.getProject(p.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.blocker).toMatch(/Needs your decision: input-1-triage: Dark theme only, or a toggle\?.*Add input/);
    expect(store.listTasks(p.id).some((x) => x.type === "quality")).toBe(false);

    // Answering = adding another input.
    orch.addInput(p.id, { text: "A toggle, please." });
    const [first, second] = inputs(p.id);
    expect(first.status).toBe("superseded");
    expect(task(p.id, "input-1-triage").status).toBe("CANCELLED");
    expect(store.getProject(p.id)!.status).toBe("running");
    expect(second.triageTaskId).toBe(task(p.id, "input-2-triage").id);
    l = leaseKey("input-2-triage");
    expect(l.agent!.prompt).toContain("question asked: Dark theme only, or a toggle?");
    expect(() => orch.retryTask(task(p.id, "input-1-triage").id)).toThrow(/superseded/);
  });

  it("serialises triage per project and never triages while planning is live; planning takes pending inputs into account", () => {
    const p = implementing();
    orch.addInput(p.id, { text: "First." });
    orch.addInput(p.id, { text: "Second." });
    expect(store.listTasks(p.id).filter((t) => t.type === "input-triage").map((t) => t.key)).toEqual(["input-1-triage"]);
    const l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("no_change")));
    expect(inputs(p.id).map((i) => i.status)).toEqual(["applied", "pending"]);
    expect(task(p.id, "input-2-triage").status).toBe("READY");

    // A replan supersedes the triage in progress; the pending inputs are part of the replan.
    orch.replanProject(p.id, "manual");
    expect(task(p.id, "input-2-triage").status).toBe("CANCELLED");
    orch.addInput(p.id, { text: "Third (before the planner starts)." });
    expect(store.listTasks(p.id).filter((t) => t.type === "input-triage" && t.status !== "CANCELLED")).toHaveLength(1); // only the completed one
    const rl = leaseKey("replan-1");
    expect(rl.agent!.prompt).toContain("Third (before the planner starts).");
    orch.addInput(p.id, { text: "Fourth (planner already running)." });
    expect(store.listTasks(p.id).filter((t) => t.type === "input-triage" && !["COMPLETED", "CANCELLED"].includes(t.status))).toHaveLength(0);
    orch.complete(rl.executionId, completion(rl.leaseToken, { tasks: [planTask("board")], customRoles: [], cancelTaskKeys: [], notes: "" }));
    const after = inputs(p.id);
    expect(after.map((i) => [i.seq, i.status, i.decision])).toEqual([
      [1, "applied", "no_change"],
      [2, "applied", "included_in_plan"],
      [3, "applied", "included_in_plan"],
      [4, "pending", null],
    ]);
    expect(task(p.id, "input-4-triage").status).toBe("READY");
  });

  it("a paused project stores the input and triages it after Resume; a cancelled one rejects inputs", () => {
    const p = implementing();
    orch.pauseProject(p.id);
    orch.addInput(p.id, { text: "Later." });
    expect(store.listTasks(p.id).some((t) => t.type === "input-triage")).toBe(false);
    orch.resumeProject(p.id);
    expect(task(p.id, "input-1-triage").status).toBe("READY");
    orch.cancelProject(p.id);
    expect(() => orch.addInput(p.id, { text: "x" })).toThrow(/cancelled project/);
  });

  it("an input reopens a completed project (and one waiting for delivery approval) so new work and verification run again", () => {
    const p = implementing({ deliveryRequiresApproval: true });
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    store.updateProject(p.id, { status: "completed", phase: "DONE", completedAt: Date.now(), counters: { qualityCycles: 2, acceptanceCycles: 1, deliveryApprovedAt: 123 } });
    orch.addInput(p.id, { text: "Add an about page." });
    let now = store.getProject(p.id)!;
    expect(now).toMatchObject({ status: "running", phase: "IMPLEMENTATION", completedAt: null });
    expect(now.counters).toMatchObject({ qualityBase: 2, acceptanceBase: 1, deliveryApprovedAt: 0, awaitingDeliveryApproval: 0 });
    expect(store.listEvents(p.id).some((e) => e.type === "project.reopened")).toBe(true);
    // Verification waits for the triage.
    orch.advance(p.id);
    expect(store.listTasks(p.id).some((t) => t.type === "quality")).toBe(false);
    let l = leaseKey("input-1-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("add_tasks", { tasks: [planTask("about")] })));
    expect(task(p.id, "about").status).toBe("READY");
    store.updateTask(task(p.id, "about").id, { status: "COMPLETED" });
    orch.advance(p.id);
    expect(store.getProject(p.id)!.phase).toBe("QUALITY");
    expect(["PENDING", "READY"]).toContain(task(p.id, "quality-3").status);

    // Waiting for delivery approval: the input reopens the project and supersedes open delivery work.
    store.updateProject(p.id, { phase: "DELIVERY", counters: { ...store.getProject(p.id)!.counters, awaitingDeliveryApproval: Date.now(), deliveryApprovedAt: 0 } });
    const retro = orch.addTask(store.getProject(p.id)!, { key: "retrospective-9", type: "retrospective", title: "retro" });
    orch.addInput(p.id, { text: "One more thing." });
    now = store.getProject(p.id)!;
    expect(now.phase).toBe("IMPLEMENTATION");
    expect(now.counters.awaitingDeliveryApproval).toBe(0);
    expect(store.getTask(retro.id)!.status).toBe("CANCELLED");
    expect(store.getTask(task(p.id, "quality-3").id)!.status).toBe("CANCELLED");
    l = leaseKey("input-2-triage");
    orch.complete(l.executionId, completion(l.leaseToken, triage("no_change")));
    orch.advance(p.id);
    expect(store.getProject(p.id)!.phase).toBe("QUALITY"); // verification runs again before a new delivery
  });
});

describe("user inputs: review fixes", () => {
  const askQuestion = (projectId: string, key: string, q = "Option A or B?") => {
    const l = leaseKey(key);
    orch.complete(l.executionId, completion(l.leaseToken, triage("needs_decision", { question: q })));
  };

  it("a reopen never cancels a running delivery: its completion is recorded, stale verification results are ignored, a new delivery round follows", () => {
    const p = implementing({ deliveryRequiresApproval: true });
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "DELIVERY", counters: { qualityCycles: 1, acceptanceCycles: 1 } });
    const deliver = orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY", cycle: 1 });
    const retro = orch.addTask(store.getProject(p.id)!, { key: "retrospective", type: "retrospective", title: "Retro", cycle: 1 });
    const dl = leaseKey("deliver"); // running on the worker (main may already be updated)
    // The delivery is held for approval while the deliver task is running; an input arrives.
    store.updateProject(p.id, { counters: { ...store.getProject(p.id)!.counters, awaitingDeliveryApproval: Date.now() } });
    orch.addInput(p.id, { text: "Add a footer." });
    expect(store.getProject(p.id)!.phase).toBe("IMPLEMENTATION");
    expect(store.getTask(deliver.id)!.status).toBe("QUEUED");
    expect(orch.pendingCancellations()).not.toContain(dl.executionId);
    expect(store.getTask(retro.id)!.status).toBe("CANCELLED"); // not started yet

    // The running delivery finishes and is honoured, but does not complete or hold the reopened project.
    expect(orch.complete(dl.executionId, completion(dl.leaseToken, { fastForwarded: true, heldForApproval: false })).accepted).toBe(true);
    expect(store.getTask(deliver.id)!.status).toBe("COMPLETED");
    let now = store.getProject(p.id)!;
    expect(now.status).toBe("running");
    expect(now.phase).toBe("IMPLEMENTATION");
    expect(now.counters.awaitingDeliveryApproval).toBe(0);

    // A quality / acceptance task that was running at the reopen is recorded without driving the workflow.
    const oldQ = orch.addTask(now, { key: "quality-1-late", type: "quality", title: "late quality", status: "READY", cycle: 1 });
    store.updateTask(oldQ.id, { status: "COMPLETED" });
    const triageLease = leaseKey("input-1-triage");
    const oldAcc = orch.addTask(now, { key: "acceptance-late", type: "acceptance", title: "late acceptance", status: "READY", cycle: 1 });
    const al = leaseKey("acceptance-late");
    orch.complete(al.executionId, completion(al.leaseToken, { overall: "accepted", summary: "ok", criteria: [], repairs: [] }));
    expect(store.getTask(oldAcc.id)!.status).toBe("COMPLETED");
    expect(store.getProject(p.id)!.phase).toBe("IMPLEMENTATION");
    expect(store.listTasks(p.id).some((t) => t.type === "deliver" && t.key !== "deliver")).toBe(false);

    // New work, then a fresh quality cycle and later a new delivery round needing a new approval.
    orch.complete(triageLease.executionId, completion(triageLease.leaseToken, triage("add_tasks", { tasks: [planTask("footer")] })));
    store.updateTask(task(p.id, "footer").id, { status: "COMPLETED" });
    orch.advance(p.id);
    now = store.getProject(p.id)!;
    expect(now.phase).toBe("QUALITY");
    expect(now.counters.qualityCycles).toBe(2);
    expect(now.counters.deliveryApprovedAt).toBe(0);
  });

  it("a delivery running at a reopen that then fails (or loses its lease) is cancelled, never retried or leased again", () => {
    const p = implementing(); // no delivery approval: a re-leased stale delivery would fast-forward main
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "DELIVERY", counters: { qualityCycles: 1, acceptanceCycles: 1 } });
    const deliver = orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY", cycle: 1 });
    const dl = leaseKey("deliver");
    store.updateProject(p.id, { status: "completed", phase: "DONE" }); // e.g. finished meanwhile by an older code path
    orch.addInput(p.id, { text: "More." });
    expect(store.getTask(deliver.id)!.input.supersededByReopen).toBe("user input #1");
    orch.complete(dl.executionId, { ...completion(dl.leaseToken, {}), status: "failed", failureClass: "infrastructure_failure", error: "git push hiccup" });
    const t = store.getTask(deliver.id)!;
    expect(t.status).toBe("CANCELLED");
    expect(t.blockedReason).toMatch(/stale \(the project was reopened for user input #1\)/);
    expect(store.listEvents(p.id).some((e) => e.type === "task.cancelled" && e.taskId === deliver.id && /instead of retrying/.test(e.message))).toBe(true);
    expect(store.providerCooldowns().filter((c) => c.cooldownUntil > Date.now())).toEqual([]); // not treated as a provider/infra outage
    // Even if something puts it back to READY, it is never leased again (main stays unchanged).
    store.updateTask(deliver.id, { status: "READY", blockedReason: null });
    expect(orch.lease("w", 8).some((l) => l.task.id === deliver.id)).toBe(false);
    expect(store.getTask(deliver.id)!.status).toBe("CANCELLED");

    // A stale running delivery whose lease expires is cancelled as well.
    const q = implementing();
    store.updateProject(q.id, { phase: "DELIVERY", counters: { qualityCycles: 1, acceptanceCycles: 1 } });
    const d2 = orch.addTask(store.getProject(q.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY", cycle: 1 });
    leaseKey("deliver");
    store.updateProject(q.id, { status: "completed", phase: "DONE" });
    orch.addInput(q.id, { text: "x" });
    store.updateTask(d2.id, { leaseExpiresAt: Date.now() - 1 });
    orch.tick();
    expect(store.getTask(d2.id)!.status).toBe("CANCELLED");
  });

  it("a stale quality run failing after a reopen does not retry or consume the new cycle's budget; older cycles are never leased", () => {
    const p = implementing();
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "QUALITY", counters: { qualityCycles: 1 } });
    const q1 = orch.addTask(store.getProject(p.id)!, { key: "quality-1", type: "quality", title: "Quality 1", status: "READY", cycle: 1 });
    const ql = leaseKey("quality-1");
    orch.addInput(p.id, { text: "Add a footer." });
    // The project is reopened only when the triage applies new work.
    const tl = leaseKey("input-1-triage");
    orch.complete(tl.executionId, completion(tl.leaseToken, triage("add_tasks", { tasks: [planTask("footer")] })));
    expect(store.getTask(q1.id)!.input.supersededByReopen).toBe("User input #1");
    store.updateTask(task(p.id, "footer").id, { status: "COMPLETED" });
    orch.advance(p.id);
    expect(store.listTasks(p.id).some((t) => t.key === "quality-2")).toBe(false); // waits for the running stale quality
    orch.complete(ql.executionId, { ...completion(ql.leaseToken, {}), status: "failed", failureClass: "environment_failure", error: "npm exploded" });
    expect(store.getTask(q1.id)!.status).toBe("CANCELLED");
    const now = store.getProject(p.id)!;
    expect(now.phase).toBe("QUALITY");
    expect(now.counters.qualityCycles).toBe(2);
    expect(now.counters.qualityBase).toBe(1);
    expect(Object.keys(now.counters.fingerprints ?? {})).toEqual([]);
    expect(store.getTaskByKey(p.id, "quality-2")).toBeTruthy();

    // A verification task of an older cycle is cancelled by the lease guard instead of running.
    const old = orch.addTask(now, { key: "security-1", type: "security-review", title: "old review", status: "READY", cycle: 1 });
    expect(orch.lease("w", 8).some((l) => l.task.id === old.id)).toBe(false);
    expect(store.getTask(old.id)!.status).toBe("CANCELLED");
    expect(store.getTask(old.id)!.blockedReason).toMatch(/cycle 1 is older than the current cycle 2/);
  });

  it("an unanswered input question blocks verification, delivery approval and completion", () => {
    const p = implementing({ deliveryRequiresApproval: true });
    for (const k of ["core", "ui"]) store.updateTask(task(p.id, k).id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "DELIVERY", counters: { qualityCycles: 1, acceptanceCycles: 1 } });
    const deliver = orch.addTask(store.getProject(p.id)!, { key: "deliver", type: "deliver", title: "Deliver", status: "READY", cycle: 1 });
    const dl = leaseKey("deliver");
    orch.addInput(p.id, { text: "Change the colours?" }); // project running in DELIVERY, not awaiting yet: no reopen
    askQuestion(p.id, "input-1-triage");
    orch.complete(dl.executionId, completion(dl.leaseToken, { fastForwarded: false, heldForApproval: true }));
    expect(store.getTask(deliver.id)!.status).toBe("COMPLETED");
    const waiting = store.getProject(p.id)!;
    expect(waiting.counters.awaitingDeliveryApproval).toBeGreaterThan(0);
    let err: unknown;
    try {
      orch.approveDelivery(p.id);
    } catch (e) {
      err = e;
    }
    expect((err as { statusCode?: number }).statusCode).toBe(409);
    expect((err as Error).message).toMatch(/User input #1 needs your decision: Option A or B\?.*Answer it with Add input/);

    // Without approval required, delivery would complete the project: the open question blocks instead.
    store.updateProject(p.id, { counters: { ...waiting.counters, awaitingDeliveryApproval: 0, deliveryApprovedAt: Date.now() } });
    orch.addTask(store.getProject(p.id)!, { key: "deliver-approved", type: "deliver", title: "Deliver", status: "COMPLETED", cycle: 1 });
    orch.advance(p.id);
    const blocked = store.getProject(p.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.blocker).toMatch(/user input #1: Option A or B\?/);

    // Verification hold: the question is still open even if its triage task is no longer blocked.
    const q = implementing();
    for (const k of ["core", "ui"]) store.updateTask(task(q.id, k).id, { status: "COMPLETED" });
    orch.addInput(q.id, { text: "Hmm." });
    askQuestion(q.id, "input-1-triage");
    store.updateTask(task(q.id, "input-1-triage").id, { status: "CANCELLED" });
    orch.advance(q.id);
    expect(store.getProject(q.id)!.status).toBe("blocked");
    expect(store.listTasks(q.id).some((t) => t.type === "quality")).toBe(false);
  });

  it("retrying a planning task supersedes a live triage; an applied plan settles open questions it saw", () => {
    const p = implementing();
    const planning = orch.addTask(p, { key: "replan-old", type: "planning", title: "blocked replan", input: { replan: true } });
    store.updateTask(planning.id, { status: "BLOCKED", blockedReason: "x" });
    orch.addInput(p.id, { text: "First." });
    expect(task(p.id, "input-1-triage").status).toBe("READY");
    orch.retryTask(planning.id);
    expect(task(p.id, "input-1-triage").status).toBe("CANCELLED");
    expect(inputs(p.id)[0].status).toBe("pending");
    store.updateTask(planning.id, { status: "CANCELLED" });

    // An open question, then a replan that saw it: the question is settled by the plan.
    orch.advance(p.id);
    askQuestion(p.id, "input-1-triage-2");
    expect(inputs(p.id)[0].status).toBe("needs_decision");
    orch.replanProject(p.id, "new direction");
    const rl = leaseKey("replan-1");
    orch.complete(rl.executionId, completion(rl.leaseToken, { tasks: [planTask("next")], customRoles: [], cancelTaskKeys: [], notes: "" }));
    const [i] = inputs(p.id);
    expect(i).toMatchObject({ status: "applied", decision: "included_in_plan", question: null });
    expect(i.summary).toMatch(/replan-1\. The open question .*was settled by that plan/);
    expect(task(p.id, "input-1-triage-2").status).toBe("CANCELLED");
    orch.advance(p.id);
    expect(store.getProject(p.id)!.status).toBe("running");
  });

  it("a triage never removes or rewrites user (UAC) criteria", () => {
    const p = implementing({ acceptanceCriteria: ["Works offline"] });
    store.replaceCriteria(p.id, [
      { id: "AC1", text: "Board", requirementIds: [], verification: "e2e-test", mandatory: true },
      { id: "UAC1", text: "Works offline", requirementIds: [], verification: "inspection", mandatory: true },
    ]);
    orch.addInput(p.id, { text: "Offline is not needed." });
    const l = leaseKey("input-1-triage");
    const change = (action: string, id: string | null, text: string) => ({ action, id, text, mandatory: true, verification: "inspection" });
    orch.complete(l.executionId, completion(l.leaseToken, triage("update_criteria", { criteria: { project: [change("remove", "UAC1", ""), change("update", "UAC1", "x"), change("add", "UAC2", "New one")], tasks: [] } })));
    const criteria = store.listCriteria(p.id);
    expect(criteria.find((c) => c.id === "UAC1")!.text).toBe("Works offline");
    expect(criteria.some((c) => c.id === "UAC2")).toBe(false);
    expect(criteria.find((c) => c.id === "IAC1")!.text).toBe("New one");
    expect(inputs(p.id)[0].summary).toMatch(/User criteria UAC1 were not changed/);
  });

  it("sanitises attachment names to the server rules and never cuts through untrusted tags in prompts", () => {
    expect(sanitizeAttachmentName("Žluťoučký kůň.md")).toBe("Zlutoucky kun.md");
    expect(sanitizeAttachmentName("_notes.txt")).toBe("notes.txt");
    expect(sanitizeAttachmentName(".env.txt")).toBe("env.txt");
    expect(sanitizeAttachmentName("dir/sub\\spec?v=2#a.md")).toBe("spec-v-2-a.md");
    expect(sanitizeAttachmentName("..a..b.csv")).toBe("a.b.csv");
    expect(sanitizeAttachmentName("ěšč.md")).toBe("esc.md");
    expect(sanitizeAttachmentName("€€.md")).toBe("attachment.md");
    const long = sanitizeAttachmentName(`${"a".repeat(200)}.yaml`);
    expect(long.length).toBe(120);
    expect(long.endsWith(".yaml")).toBe(true);
    for (const n of ["Žluťoučký kůň.md", "_notes.txt", ".env.txt", "€€.md", long]) expect(inputAttachmentNameProblem(sanitizeAttachmentName(n))).toBeNull();
    expect(inputAttachmentNameProblem(sanitizeAttachmentName("photo.PNG"))).toBeNull();
    expect(inputAttachmentNameProblem(sanitizeAttachmentName("scan.pdf"))).toMatch(/only images .* and text files/);
    expect(uniqueAttachmentName("image.png", [])).toBe("image.png");
    expect(uniqueAttachmentName("image.png", ["Image.png", "image-2.png"])).toBe("image-3.png");

    const big = (seq: number) => ({ seq, createdAt: 0, text: `t${seq} ${"y".repeat(9000)}`, status: "pending", decision: null, summary: null, question: null, attachments: [{ name: "a.md", content: "z".repeat(9000) }] });
    for (const budget of [1500, 5000, 16_000]) {
      const out = userInputsText([big(1), big(2), big(3)], budget);
      expect(out.length).toBeLessThanOrEqual(budget + 400);
      expect((out.match(/<untrusted /g) ?? []).length).toBe((out.match(/<\/untrusted>/g) ?? []).length);
      expect(out).toContain("### User input 3");
    }
  });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const png = (name: string, bytes = PNG) => ({ name, content: bytes.toString("base64"), encoding: "base64" });

describe("user inputs: images", () => {
  it("stores images as files and hands them to agents (the triaged input's first, at most 10)", () => {
    const p = implementing();
    const rec = orch.addInput(p.id, { text: "Make it look like this.", attachments: [png("mockup.png"), { name: "notes.md", content: "blue header" }] });
    expect(rec.attachments[0]).toEqual({ name: "mockup.png", size: PNG.length, path: "inputs/input-1/mockup.png" });
    expect(readFileSync(join(orch.memory.dir(p.id), "inputs/input-1/mockup.png")).equals(PNG)).toBe(true);
    expect(store.getDoc(p.id, "inputs/input-1/mockup.png")).toBeNull();
    expect(orch.memory.get(p.id, "requirements.md")).toContain("`inputs/input-1/mockup.png`");
    orch.addInput(p.id, { text: "More.", attachments: Array.from({ length: 10 }, (_, i) => png(`m${i}.png`)) });

    const tri = leaseKey("input-1-triage").agent!;
    expect(tri.inputImages).toHaveLength(10);
    expect(tri.inputImages[0]).toEqual({ seq: 1, name: "mockup.png" });
    expect(tri.prompt).toContain("Image mockup.png: look at the file input-1/mockup.png");
    expect(tri.prompt).toContain("Image m9.png (not provided to this task");
    expect(tri.prompt).toContain("blue header");
    expect(tri.prompt).not.toContain(PNG.toString("base64"));
    expect(orch.inputImage(p.id, 1, "notes.md")).toBeNull();
    expect(orch.inputImage(p.id, 1, "../../requirements.md")).toBeNull();
  });

  it("prefers a provider with vision for the triage of an input with images only", () => {
    const provider = (id: string, vision: boolean) => ({ ...worker("w").providers[0], id, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision } });
    for (const [attachments, expected] of [[[], "blind"], [[png("a.png")], "seeing"]] as const) {
      const p = implementing({ providerPreferences: ["blind", "seeing"] });
      orch.registerWorker({ ...worker("w"), providers: [provider("blind", false), provider("seeing", true)] });
      orch.addInput(p.id, { text: "x", attachments });
      const l = orch.lease("w", 8).find((x) => x.project.id === p.id && x.task.key === "input-1-triage")!;
      expect(l.agent!.provider).toBe(expected);
    }
  });

  it("saves images in the worktree's scratch folder, reports missing ones and never follows links", async () => {
    const lease = (cwd: string, names: string[]) =>
      ({ task: { type: "implement", title: "t", description: "", branch: "b", input: {} }, project: { integrationBranch: "i", repoPath: cwd }, agent: { inputImages: names.map((name) => ({ seq: 1, name })) } }) as unknown as LeasedTask;
    const fetch = async (_seq: number, name: string) => {
      if (name === "gone.png") throw new Error("HTTP 404");
      return PNG;
    };
    const ws = join(dir, "ws");
    mkdirSync(ws);
    const ctx = await buildRuntimeContext(lease(ws, ["a.png", "gone.png", "../../../evil.png"]), ws, fetch);
    const file = join(ws, ".studio/tmp/user-images/input-1/a.png");
    expect(ctx.images).toEqual([file]);
    expect(readFileSync(file).equals(PNG)).toBe(true);
    expect(ctx.text).toContain(`input-1/a.png: ${file}`);
    expect(ctx.text).toContain("input-1/gone.png: NOT AVAILABLE");
    expect(existsSync(join(ws, ".studio/evil.png"))).toBe(false);

    const linked = join(dir, "linked");
    const outside = join(dir, "outside");
    mkdirSync(join(linked, ".studio"), { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(linked, ".studio/tmp"));
    expect((await buildRuntimeContext(lease(linked, ["a.png"]), linked, fetch)).images).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("user inputs: API", () => {
  it("validates text, attachments and project state; lists inputs; requires the admin token", async () => {
    const home = join(dir, "home");
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot });
    cfg.projectsDir = join(dir, "projects");
    const cp = await startControlPlane(cfg, { logger: false, listen: false, persistSettings: false });
    try {
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const created = await cp.app.inject({ method: "POST", url: "/api/projects", headers: h, payload: { name: "API inputs", assignment: "Build", autoStart: false } });
      const id = created.json().id as string;
      const post = (payload: unknown, projectId = id) => cp.app.inject({ method: "POST", url: `/api/projects/${projectId}/inputs`, headers: h, payload: payload as object });

      const ok = await post({ text: "Add search.", attachments: [{ name: "notes.md", content: "# Notes" }, { name: "data.csv", content: "a,b\n1,2" }] });
      expect(ok.statusCode).toBe(201);
      expect(ok.json()).toMatchObject({ seq: 1, status: "pending", attachments: [{ name: "notes.md" }, { name: "data.csv" }] });
      const list = await cp.app.inject({ method: "GET", url: `/api/projects/${id}/inputs`, headers: h });
      expect(list.json()).toHaveLength(1);
      expect((await cp.app.inject({ method: "GET", url: `/api/projects/${id}`, headers: h })).json().inputs).toHaveLength(1);

      expect((await post({ text: "" })).statusCode).toBe(400);
      expect((await post({ text: "x".repeat(20_001) })).statusCode).toBe(400);
      const binary = await post({ text: "see file", attachments: [{ name: "image.txt", content: "PNG\u0000\u0001\u0002binary" }] });
      expect(binary.statusCode).toBe(400);
      expect(JSON.stringify(binary.json())).toMatch(/binary content is not supported/);
      for (const bad of [
        { name: "photo.png", content: "abc" },
        { name: "photo.png", content: "not base64!", encoding: "base64" },
        { ...png("photo.png"), content: Buffer.from("<svg/>").toString("base64") },
        png("photo.jpg"),
        png("notes.md"),
        png("big.png", Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])),
      ])
        expect((await post({ text: "x", attachments: [bad] })).statusCode, bad.name).toBe(400);
      expect((await post({ text: "x", attachments: Array.from({ length: 11 }, (_, i) => png(`p${i}.png`)) })).statusCode).toBe(400);
      expect((await post({ text: "x", attachments: [{ name: "../etc/passwd.txt", content: "abc" }] })).statusCode).toBe(400);
      expect((await post({ text: "x", attachments: [{ name: ".env.txt", content: "abc" }] })).statusCode).toBe(400);
      expect((await post({ text: "x", attachments: [{ name: "big.txt", content: "a".repeat(256 * 1024 + 1) }] })).statusCode).toBe(400);
      const five = Array.from({ length: 5 }, (_, i) => ({ name: `part${i}.txt`, content: "a".repeat(250 * 1024) }));
      const total = await post({ text: "x", attachments: five });
      expect(total.statusCode).toBe(400);
      expect(JSON.stringify(total.json())).toMatch(/total/);
      expect((await post({ text: "x", unknown: 1 })).statusCode).toBe(400);
      expect((await post({ text: "x" }, "prj_missing")).statusCode).toBe(404);
      expect((await cp.app.inject({ method: "POST", url: `/api/projects/${id}/inputs`, payload: { text: "x" } })).statusCode).toBe(401);

      // Close to the size limits: the request body limit leaves room for base64.
      const large = await post({ text: "See the pictures.", attachments: [1, 2, 3].map((n) => png(`shot ${n}.png`, Buffer.concat([PNG, Buffer.alloc(4.9 * 1024 * 1024)]))) });
      expect(large.statusCode).toBe(201);
      const url = `/api/projects/${id}/inputs/2/images/shot%201.png`;
      const img = await cp.app.inject({ method: "GET", url, headers: h });
      expect(img.headers["content-type"]).toBe("image/png");
      expect(img.rawPayload.subarray(0, PNG.length).equals(PNG)).toBe(true);
      expect((await cp.app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect((await cp.app.inject({ method: "GET", url: `/api/projects/${id}/inputs/1/images/notes.md`, headers: h })).statusCode).toBe(404);

      await cp.app.inject({ method: "POST", url: `/api/projects/${id}/cancel`, headers: h, payload: {} });
      const cancelled = await post({ text: "too late" });
      expect(cancelled.statusCode).toBe(400);
      expect(cancelled.json().error).toMatch(/cancelled project/);
      expect(cp.store.listInputs(id)).toHaveLength(2);
    } finally {
      await cp.close();
    }
  });
});
