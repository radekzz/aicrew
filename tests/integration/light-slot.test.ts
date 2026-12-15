import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store, type Project, type Task } from "@aicrew/persistence";
import { Catalog, isLightTask, Orchestrator } from "@aicrew/orchestrator";
import { ensureConfigFile, loadConfig, MAX_LEASE_SLOTS, MAX_LIGHT_SLOTS, MAX_WORKER_CONCURRENCY, type WorkerRegistration } from "@aicrew/shared";
import { startControlPlane } from "@aicrew/control-plane";

/**
 * Light slot: input triage and replans (structured, no worktree, no project tooling) run on top of a
 * worker's concurrency limit, so a user input never waits behind long builds; heavy work never uses it.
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
  maxConcurrentAgents: 2,
  providers: [{ id: "fake", installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } }],
  workspacesDir: "/tmp/ws",
  priority: 0,
  schedule: [],
  resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 100 },
  ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-light-"));
  store = new Store(join(dir, "db.sqlite"));
  orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 60_000 });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A project in implementation (first plan applied) with independent READY implement tasks. */
function implementing(name: string, keys: string[], maxParallelTasks = 8): Project {
  const p = orch.createProject({ name, assignment: "Build a game", settings: { providerPreferences: ["fake"], maxParallelTasks } });
  for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
  const proj = store.updateProject(p.id, { phase: "IMPLEMENTATION", homeWorkerId: "w", adapter: "nodejs" });
  orch.addTask(proj, { key: "planning", type: "planning", title: "plan", status: "COMPLETED" });
  for (const k of keys) orch.addTask(proj, { key: k, type: "implement", title: k, acceptanceCriteria: [`${k} works`] });
  orch.advance(p.id);
  return store.getProject(p.id)!;
}
const task = (projectId: string, key: string) => store.getTaskByKey(projectId, key)!;
const keys = (ls: Array<{ task: { key: string } }>) => ls.map((l) => l.task.key);
const triageOf = (projectId: string) => store.listTasks(projectId).find((t) => t.type === "input-triage")!;

/** Worker "w" (limit 2, 1 light slot by default) runs two long code tasks; a third waits. */
function busy() {
  orch.registerWorker(worker("w"));
  const p = implementing("game", ["build", "e2e", "level"]);
  const first = orch.lease("w", 2);
  expect(first).toHaveLength(2);
  expect(first.every((l) => l.agent?.mode === "code")).toBe(true);
  return p;
}

describe("light slot: classification", () => {
  it("only input triage and effective replans are light; initial planning, early replans, reviews, code and system tasks are heavy", () => {
    const mk = (type: string, input: Record<string, unknown> = {}, status = "READY", id = "t1") => ({ id, type, input, status }) as unknown as Task;
    const applied = [mk("planning", {}, "COMPLETED", "plan-1")];
    const t = (type: string, input: Record<string, unknown> = {}) => isLightTask(mk(type, input), applied);
    expect(t("input-triage")).toBe(true);
    expect(t("planning", { replan: true, reason: "input" })).toBe(true);
    expect(t("planning")).toBe(false);
    // A "replan" before any plan was applied makes the full initial plan: heavy.
    expect(isLightTask(mk("planning", { replan: true }), [])).toBe(false);
    expect(isLightTask(mk("planning", { replan: true }), [mk("planning", {}, "CANCELLED", "plan-0")])).toBe(false);
    for (const type of ["implement", "repair", "conflict", "docs", "review", "analysis", "architecture", "acceptance", "integrate", "quality", "deliver", "bootstrap", "preview"]) {
      expect(t(type), type).toBe(false);
    }
  });
});

describe("light slot: leasing", () => {
  it("leases a READY input triage at once into the light slot while both normal slots run long code tasks", () => {
    const p = busy();
    expect(orch.lease("w", 3)).toEqual([]); // the waiting heavy task does not get the light slot
    orch.addInput(p.id, { text: "The jump feels floaty, make it snappier." });
    const triage = triageOf(p.id);
    expect(triage.status).toBe("READY");
    const got = orch.lease("w", 3);
    expect(keys(got)).toEqual([triage.key]);
    expect(got[0].agent?.mode).toBe("structured");
    expect(store.listLeasedTasks().filter((t) => t.leaseWorkerId === "w")).toHaveLength(3);
    // Still full for heavy work.
    expect(orch.lease("w", 3)).toEqual([]);
    expect(task(p.id, "level").status).toBe("READY");
  });

  it("an input triage is not held by the project's parallel limit when the project's slots run long code tasks", () => {
    orch.registerWorker(worker("w"));
    const p = implementing("game", ["build", "e2e", "level"], 2);
    expect(orch.lease("w", 2)).toHaveLength(2); // the project's limit (2) is reached
    orch.addInput(p.id, { text: "Missions are too easy, add a way to lose." });
    const triage = triageOf(p.id);
    expect(keys(orch.lease("w", 3))).toEqual([triage.key]);
    expect(orch.lease("w", 3)).toEqual([]);
    expect(task(p.id, "level").status).toBe("READY");
  });

  it("a running triage does not count toward the project's parallel limit; heavy work stays within it", () => {
    orch.registerWorker(worker("w", { maxConcurrentAgents: 4 }));
    const p = implementing("game", ["build", "e2e", "level"], 2);
    orch.addInput(p.id, { text: "Missions are too easy, add a way to lose." });
    const triage = triageOf(p.id);
    const first = keys(orch.lease("w", 2));
    expect(first).toHaveLength(2);
    expect(first[0]).toBe(triage.key); // light first, then one heavy task
    // Worker capacity is free; the project's limit (2) admits a second heavy task because the triage does not count.
    expect(orch.lease("w", 4)).toHaveLength(1);
    // Two heavy tasks run: the third waits for the project's limit even though the worker has capacity.
    expect(orch.lease("w", 4)).toEqual([]);
    expect(store.listLeasedTasks().filter((t) => t.projectId === p.id && t.type !== "input-triage")).toHaveLength(2);
  });

  it("a second light task waits for the light slot (or a free normal slot)", () => {
    const p = busy();
    const q = implementing("other", []);
    orch.addInput(p.id, { text: "Input A" });
    orch.addInput(q.id, { text: "Input B" });
    const a = triageOf(p.id);
    const b = triageOf(q.id);
    const got = orch.lease("w", 4);
    expect(got).toHaveLength(1); // one light slot
    const leased = got[0].task.id;
    const waiting = leased === a.id ? b : a;
    expect(orch.lease("w", 4)).toEqual([]);
    expect(store.getTask(waiting.id)!.status).toBe("READY");

    // A normal slot frees up: the waiting light task goes first (priority), not the heavy "level".
    orch.cancelTask(task(p.id, "build").id);
    expect(keys(orch.lease("w", 4))).toEqual([waiting.key]);
    expect(task(p.id, "level").status).toBe("READY");
  });

  it("heavy tasks never use the light slot, also when it is free", () => {
    busy();
    const before = store.listLeasedTasks().length;
    for (let i = 0; i < 3; i++) expect(orch.lease("w", 5)).toEqual([]);
    expect(store.listLeasedTasks().length).toBe(before);
  });

  it("light tasks overflowing into normal slots keep heavy tasks within the limit", () => {
    orch.registerWorker(worker("w"));
    const p = implementing("game", ["build", "e2e"]);
    const q = implementing("other", []);
    orch.addInput(p.id, { text: "A" });
    orch.addInput(q.id, { text: "B" });
    // Light tasks first: triage A takes the light slot, triage B a normal slot; one normal slot is left
    // for exactly one heavy task, the other waits.
    expect(orch.lease("w", 8).map((l) => l.task.type)).toEqual(["input-triage", "input-triage", "implement"]);
    expect(orch.lease("w", 8)).toEqual([]);
    const mine = store.listLeasedTasks().filter((t) => t.leaseWorkerId === "w");
    expect(mine.filter((t) => !isLightTask(t, store.listTasks(t.projectId)))).toHaveLength(1);
    expect(mine).toHaveLength(3); // limit 2 + 1 light
  });

  it("a replan requested while the normal slots are busy (other project's builds) is leased into the light slot", () => {
    const p = busy(); // "build" and "e2e" of project "game" run
    const q = implementing("other", []);
    const replan = orch.replanProject(q.id, "user asked for a different feature order");
    expect(isLightTask(store.getTask(replan.id)!, store.listTasks(q.id))).toBe(true);
    expect(keys(orch.lease("w", 3))).toEqual([replan.key]);
    expect(task(p.id, "build").leaseWorkerId).toBe("w");
    expect(task(p.id, "e2e").leaseWorkerId).toBe("w");
  });

  it("a replan before any plan was applied (a full initial plan) is heavy and waits for a normal slot", () => {
    const p = busy();
    const fresh = orch.createProject({ name: "fresh", assignment: "Build a tool", settings: { providerPreferences: ["fake"], maxParallelTasks: 8 } });
    for (const t of store.listTasks(fresh.id)) store.updateTask(t.id, { status: "CANCELLED" });
    store.updateProject(fresh.id, { homeWorkerId: "w", adapter: "nodejs" });
    const replan = orch.replanProject(fresh.id, "start over");
    expect(store.getTask(replan.id)!.status).toBe("READY");
    expect(isLightTask(store.getTask(replan.id)!, store.listTasks(fresh.id))).toBe(false);
    expect(orch.lease("w", 3)).toEqual([]);
    orch.cancelTask(task(p.id, "build").id);
    expect(keys(orch.lease("w", 3))).toContain(replan.key);
  });

  it("light slots 0 disables the light slot; light tasks still go first into a free normal slot", () => {
    const p = busy();
    orch.setWorkerLightSlots("w", 0);
    orch.addInput(p.id, { text: "Make the menu bigger." });
    const triage = triageOf(p.id);
    expect(orch.lease("w", 3)).toEqual([]);
    expect(store.getTask(triage.id)!.status).toBe("READY");
    orch.cancelTask(task(p.id, "build").id);
    // "level" (heavy, older) is also READY: the light triage is leased first.
    expect(keys(orch.lease("w", 1))).toEqual([triage.key]);
    expect(task(p.id, "level").status).toBe("READY");
  });

  it("limit 0 pauses the worker, light slots included", () => {
    const p = busy();
    orch.setWorkerLimit("w", 0);
    orch.addInput(p.id, { text: "x" });
    expect(orch.lease("w", 3)).toEqual([]);
  });
});

describe("light slot: configuration", () => {
  it("registration uses the worker's light slots (default 1); a dashboard value survives re-registration", () => {
    expect(orch.registerWorker(worker("w")).lightSlots).toBe(1);
    expect(orch.registerWorker(worker("w2", { lightSlots: 3 })).lightSlots).toBe(3);
    orch.setWorkerLightSlots("w", 0);
    expect(orch.registerWorker(worker("w", { lightSlots: 2 })).lightSlots).toBe(0);
  });

  it("config.json lightSlots and STUDIO_LIGHT_SLOTS set the worker's light slots", () => {
    const home = join(dir, "home");
    ensureConfigFile(home);
    expect(loadConfig({ home, repoRoot }).lightSlots).toBe(1);
    const prev = process.env.STUDIO_LIGHT_SLOTS;
    process.env.STUDIO_LIGHT_SLOTS = "0";
    try {
      expect(loadConfig({ home, repoRoot }).lightSlots).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.STUDIO_LIGHT_SLOTS;
      else process.env.STUDIO_LIGHT_SLOTS = prev;
    }
  });

  it("the lease request limit is derived from the worker limit and light slot bounds", () => {
    expect(MAX_LEASE_SLOTS).toBe(MAX_WORKER_CONCURRENCY + MAX_LIGHT_SLOTS);
  });

  it("API: workers limit endpoint sets light slots; the lease response carries the effective limits", async () => {
    const home = join(dir, "home");
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot });
    cfg.projectsDir = join(dir, "projects");
    const cp = await startControlPlane(cfg, { logger: false, listen: false, persistSettings: false });
    try {
      const admin = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const wk = { authorization: `Bearer ${cfg.workerToken}`, "x-worker-id": "remote", "content-type": "application/json" };
      const reg = await cp.app.inject({ method: "POST", url: "/api/worker/register", headers: wk, payload: worker("remote", { lightSlots: 2 }) });
      expect(reg.statusCode).toBe(200);
      expect(reg.json().worker).toMatchObject({ maxConcurrent: 2, lightSlots: 2 });

      const set = await cp.app.inject({ method: "POST", url: "/api/workers/remote/limit", headers: admin, payload: { lightSlots: 0 } });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ maxConcurrent: 2, lightSlots: 0, configuredLight: 0 });
      const both = await cp.app.inject({ method: "POST", url: "/api/workers/remote/limit", headers: admin, payload: { maxConcurrent: 3, lightSlots: 1 } });
      expect(both.json()).toMatchObject({ maxConcurrent: 3, lightSlots: 1 });
      expect((await cp.app.inject({ method: "POST", url: "/api/workers/remote/limit", headers: admin, payload: {} })).statusCode).toBe(400);
      expect((await cp.app.inject({ method: "POST", url: "/api/workers/remote/limit", headers: admin, payload: { lightSlots: 9 } })).statusCode).toBe(400);
      expect((await cp.app.inject({ method: "POST", url: "/api/workers/nope/limit", headers: admin, payload: { lightSlots: 1 } })).statusCode).toBe(404);

      // Boundary: the largest limit plus light slots is a valid lease request.
      const big = { authorization: `Bearer ${cfg.workerToken}`, "x-worker-id": "big", "content-type": "application/json" };
      expect((await cp.app.inject({ method: "POST", url: "/api/worker/register", headers: big, payload: worker("big", { maxConcurrentAgents: 32, lightSlots: 1 }) })).statusCode).toBe(200);
      expect((await cp.app.inject({ method: "POST", url: "/api/worker/lease", headers: big, payload: { slots: 33, waitMs: 0 } })).statusCode).toBe(200);
      expect((await cp.app.inject({ method: "POST", url: "/api/worker/lease", headers: big, payload: { slots: MAX_LEASE_SLOTS, waitMs: 0 } })).statusCode).toBe(200);
      expect((await cp.app.inject({ method: "POST", url: "/api/worker/lease", headers: big, payload: { slots: MAX_LEASE_SLOTS + 1, waitMs: 0 } })).statusCode).toBe(400);

      const lease = await cp.app.inject({ method: "POST", url: "/api/worker/lease", headers: wk, payload: { slots: 0, waitMs: 0 } });
      expect(lease.statusCode).toBe(200);
      expect(lease.json()).toEqual({ tasks: [], limits: { maxConcurrent: 3, lightSlots: 1 } });
    } finally {
      await cp.close();
    }
  });
});
