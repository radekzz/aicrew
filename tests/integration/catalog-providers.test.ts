import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator, effectiveProviderPrefs, pickModel } from "@aicrew/orchestrator";
import { ensureConfigFile, isValidModelId, loadConfig, NO_PROVIDER_SETTINGS, type WorkerRegistration } from "@aicrew/shared";
import { startControlPlane } from "@aicrew/control-plane";

/** User catalog (roles/skills in $STUDIO_HOME/catalog) and the installation's optional provider settings. */
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-cat-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const role = (extra: Record<string, unknown> = {}) => ({ role: "Lua Developer", complexity: "standard", skills: ["nodejs"], preferredProviders: ["codex"], instructions: "# Lua\n\nWrite idiomatic Lua.", ...extra });
const skill = (extra: Record<string, unknown> = {}) => ({ description: "Lua scripting", version: "1", triggers: ["lua"], adapters: [], body: "# Lua\n\n- Use local variables.", ...extra });

describe("user catalog", () => {
  it("custom entries, overrides of built-ins, reset and delete protection; nothing is written to the repository", () => {
    const user = join(dir, "catalog");
    const c = new Catalog(repoRoot, user);
    const builtinReviewer = c.agents.get("code-reviewer")!;
    expect(c.agentSource("code-reviewer")).toBe("builtin");

    // Custom role + skill
    c.saveAgent("lua-developer", role(), { create: true });
    expect(c.agentSource("lua-developer")).toBe("custom");
    expect(c.agents.get("lua-developer")!.instructions).toContain("idiomatic Lua");
    c.saveSkill("lua", skill(), { create: true });
    expect(c.skillSource("lua")).toBe("custom");
    expect(c.skills.get("lua")!.triggers).toEqual(["lua"]);
    expect(() => c.saveAgent("lua-developer", role(), { create: true })).toThrow(/already exists/);

    // Override a built-in: same id wins, a fresh catalog (restart) sees it too.
    c.saveAgent("code-reviewer", { ...builtinReviewer, instructions: "Be extra strict." });
    expect(c.agentSource("code-reviewer")).toBe("overridden");
    expect(new Catalog(repoRoot, user).agents.get("code-reviewer")!.instructions).toBe("Be extra strict.");
    expect(new Catalog(repoRoot).agents.get("code-reviewer")!.instructions).toBe(builtinReviewer.instructions); // repo untouched
    expect(existsSync(join(repoRoot, "agents", "lua-developer.md"))).toBe(false);

    // Reset = delete the override; built-ins themselves cannot be deleted.
    expect(c.deleteAgent("code-reviewer")).toBe("builtin");
    expect(c.agents.get("code-reviewer")!.instructions).toBe(builtinReviewer.instructions);
    expect(() => c.deleteAgent("code-reviewer")).toThrow(/built-in role/);
    expect(() => c.deleteSkill("unity")).toThrow(/built-in skill/);
    expect(c.deleteAgent("lua-developer")).toBeNull();
    expect(c.agents.has("lua-developer")).toBe(false);
    expect(c.deleteSkill("lua")).toBeNull();
    expect(c.skills.has("lua")).toBe(false);

    // Private files
    c.saveAgent("lua-developer", role());
    if (process.platform !== "win32") {
      expect(statSync(join(user, "agents", "lua-developer.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(user, "agents")).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects path traversal, invalid definitions and symlinked catalog folders", () => {
    const user = join(dir, "catalog");
    const c = new Catalog(repoRoot, user);
    for (const id of ["../evil", "a/b", "..", "UPPER", "-flag", "x".repeat(65), "a\\b"]) {
      expect(() => c.saveAgent(id, role()), id).toThrow(/ids are/);
      expect(() => c.saveSkill(id, skill()), id).toThrow(/ids are/);
    }
    expect(() => c.saveAgent("x", role({ complexity: "extreme" }))).toThrow();
    expect(() => c.saveAgent("x", role({ instructions: "" }))).toThrow(/instructions/);
    expect(() => c.saveSkill("x", skill({ body: "" }))).toThrow();
    expect(() => c.saveSkill("x", skill({ unknown: 1 }))).toThrow();
    // A symlinked skills folder (escape attempt) is refused.
    mkdirSync(user, { recursive: true });
    const outside = join(dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(user, "skills"));
    expect(() => c.saveSkill("lua", skill())).toThrow(/not a plain directory/);
    expect(lstatSync(join(user, "skills")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "lua"))).toBe(false);
  });
});

describe("provider settings and routing", () => {
  const workerReg = (providers: string[]): WorkerRegistration => ({
    workerId: "w",
    platform: "darwin",
    architecture: "arm64",
    memoryGB: 16,
    capabilities: ["git", "nodejs"],
    maxConcurrentAgents: 2,
    providers: providers.map((p) => ({ id: p, installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } })),
    workspacesDir: "/tmp/ws",
    priority: 0,
    schedule: [],
    resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 100 },
  });

  it("validates model ids conservatively (they become CLI arguments)", () => {
    for (const ok of ["opus", "gpt-5-codex", "anthropic/claude-sonnet-4", "qwen2.5-coder:7b", "llama3.1@latest"]) expect(isValidModelId(ok), ok).toBe(true);
    for (const bad of ["-m", "--dangerously", "a b", "x;rm -rf /", "$(id)", "a`b`", "", "x".repeat(200), "a&b", "a|b"]) expect(isValidModelId(bad), bad).toBe(false);
  });

  it("global disable and default order apply; project choices still win; default and role models are used", () => {
    const g = { disabled: ["codex"], order: ["ollama", "claude-code"], models: { "claude-code": "sonnet", codex: "bad model" }, ollamaRoleModels: { "documentation-engineer": "qwen2.5:7b" } };
    // Project with the default order follows the installation's order; globally disabled is added.
    const def = effectiveProviderPrefs({ providerPreferences: ["claude-code", "codex", "opencode", "ollama"], disabledProviders: [] }, g);
    expect(def.preferences).toEqual(["ollama", "claude-code", "codex", "opencode"]);
    expect(def.disabled).toEqual(["codex"]);
    // A project's own order wins.
    expect(effectiveProviderPrefs({ providerPreferences: ["codex", "claude-code"], disabledProviders: ["ollama"] }, g)).toEqual({ preferences: ["codex", "claude-code"], disabled: ["ollama", "codex"] });
    // Without settings nothing changes (fresh clone).
    expect(effectiveProviderPrefs({ providerPreferences: ["claude-code", "codex", "opencode", "ollama"], disabledProviders: [] }, NO_PROVIDER_SETTINGS).preferences).toEqual(["claude-code", "codex", "opencode", "ollama"]);

    const task = { type: "implement" } as never;
    const r = (id: string) => ({ id }) as never;
    const base = { modelOverrides: {} as Record<string, string>, defaultModels: g.models, ollamaRoleModels: g.ollamaRoleModels, task };
    expect(pickModel({ ...base, role: r("backend-developer") }, "claude-code")).toBe("sonnet");
    expect(pickModel({ ...base, role: r("backend-developer") }, "codex")).toBeNull(); // invalid default ignored
    expect(pickModel({ ...base, role: r("documentation-engineer") }, "ollama")).toBe("qwen2.5:7b");
    expect(pickModel({ ...base, modelOverrides: { "backend-developer": "claude-code:opus" }, role: r("backend-developer") }, "claude-code")).toBe("opus");
    expect(pickModel({ modelOverrides: {}, task, role: r("x") }, "claude-code")).toBeNull(); // provider's own default
  });

  it("the scheduler never routes to a globally disabled provider and passes the default model", () => {
    const store = new Store(join(dir, "db.sqlite"));
    try {
      let settings = { ...NO_PROVIDER_SETTINGS, disabled: ["claude-code"], models: { codex: "gpt-5-codex" } };
      const orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), providerSettings: () => settings });
      orch.registerWorker(workerReg(["claude-code", "codex"]));
      const p = orch.createProject({ name: "p", assignment: "x" });
      store.updateTask(store.getTaskByKey(p.id, "bootstrap")!.id, { status: "COMPLETED" });
      orch.advance(p.id);
      const [l] = orch.lease("w", 1);
      expect(l.task.key).toBe("analysis");
      expect(l.agent!.provider).toBe("codex");
      expect(l.agent!.model).toBe("gpt-5-codex");
      // All providers disabled: the task waits.
      orch.cancelProject(p.id);
      settings = { ...settings, disabled: ["claude-code", "codex"] };
      const p2 = orch.createProject({ name: "p2", assignment: "x" });
      store.updateTask(store.getTaskByKey(p2.id, "bootstrap")!.id, { status: "COMPLETED" });
      orch.advance(p2.id);
      expect(orch.lease("w", 1)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("re-detection requests reach the worker with its next heartbeat", () => {
    const store = new Store(join(dir, "db.sqlite"));
    try {
      const orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data") });
      orch.registerWorker(workerReg(["codex"]));
      const hb = { workerId: "w", resources: workerReg([]).resources!, runningExecutions: [], draining: false };
      expect(orch.heartbeat(hb).redetect).toBe(false);
      expect(orch.requestRedetect()).toEqual(["w"]);
      expect(orch.heartbeat(hb).redetect).toBe(true);
      expect(orch.heartbeat(hb).redetect).toBe(false); // delivered once
    } finally {
      store.close();
    }
  });
});

describe("catalog and provider settings API", () => {
  it("admin API: list sources, create/override/reset roles and skills, 400 on invalid input, provider settings persist", async () => {
    const home = join(dir, "home");
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    process.env.STUDIO_PORT = String(port);
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot });
    mkdirSync(join(home, "x"), { recursive: true });
    const cp = await startControlPlane(cfg, { logger: false, dashboardDir: join(home, "x") });
    try {
      const base = `http://127.0.0.1:${port}`;
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const call = (method: string, path: string, body?: unknown) =>
        fetch(`${base}${path}`, { method, headers: body === undefined ? { authorization: h.authorization } : h, body: body === undefined ? undefined : JSON.stringify(body) });

      expect((await fetch(`${base}/api/agents/x`, { method: "PUT", body: "{}" })).status).toBe(401);
      const agents = (await (await call("GET", "/api/agents")).json()) as Array<{ id: string; source: string; instructions: string }>;
      expect(agents.find((a) => a.id === "orchestrator")!.source).toBe("builtin");

      expect((await call("POST", "/api/agents", { id: "lua-developer", ...role() })).status).toBe(201);
      expect((await call("POST", "/api/agents", { id: "lua-developer", ...role() })).status).toBe(409);
      const bad = await call("PUT", "/api/agents/lua-developer", role({ complexity: "extreme" }));
      expect(bad.status).toBe(400);
      expect((await call("PUT", "/api/agents/..%2Fevil", role())).status).toBe(400);
      const reviewer = agents.find((a) => a.id === "code-reviewer")!;
      const ov = await call("PUT", "/api/agents/code-reviewer", { ...reviewer, instructions: "Stricter." });
      expect(((await ov.json()) as { source: string }).source).toBe("overridden");
      expect((await (await call("DELETE", "/api/agents/code-reviewer")).json()).source).toBe("builtin");
      expect((await call("DELETE", "/api/agents/code-reviewer")).status).toBe(400);

      expect((await call("POST", "/api/skills", { id: "lua", ...skill() })).status).toBe(201);
      expect((await call("PUT", "/api/skills/lua", skill({ body: "" }))).status).toBe(400);
      const skills = (await (await call("GET", "/api/skills")).json()) as Array<{ name: string; source: string; path?: string }>;
      expect(skills.find((s) => s.name === "lua")!.source).toBe("custom");
      expect(skills.find((s) => s.name === "lua")!.path).toBeUndefined();

      // Provider settings: optional, validated, persisted (tokens and unknown keys kept).
      const initial = await (await call("GET", "/api/provider-settings")).json();
      expect(initial).toMatchObject({ disabled: [], order: [], models: {} });
      const cfgPath = join(home, "config.json");
      const before = JSON.parse(readFileSync(cfgPath, "utf8"));
      writeFileSync(cfgPath, JSON.stringify({ ...before, ollama: { ...before.ollama, keepAlive: "5m" } }), { mode: 0o600 });
      const next = { disabled: ["opencode"], order: ["codex", "claude-code"], models: { "claude-code": "sonnet" }, ollama: { host: "http://127.0.0.1:11434", roleModels: { "documentation-engineer": "qwen2.5:7b" } } };
      expect((await call("PUT", "/api/provider-settings", next)).status).toBe(200);
      for (const invalid of [
        { ...next, models: { codex: "--yolo" } },
        { ...next, disabled: ["my-cli"] },
        { ...next, ollama: { host: "file:///etc/passwd", roleModels: {} } },
        { ...next, ollama: { host: "http://user:pw@host:1", roleModels: {} } },
        { ...next, allowPaidApiProviders: true },
      ])
        expect((await call("PUT", "/api/provider-settings", invalid)).status, JSON.stringify(invalid)).toBe(400);
      const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      expect(saved.providers).toEqual({ disabled: ["opencode"], order: ["codex", "claude-code"], models: { "claude-code": "sonnet" } });
      expect(saved.ollama.roleModels).toEqual({ "documentation-engineer": "qwen2.5:7b" });
      expect(saved.ollama.keepAlive).toBe("5m"); // unknown nested keys are kept
      expect(saved.adminToken).toBe(cfg.adminToken);
      expect(saved.allowPaidApiProviders).toBe(false);
      expect((await (await call("POST", "/api/providers/redetect", {})).json()).requested).toEqual([]);

      // Delivery approval and task acceptance-criteria edits.
      const proj = (await (await call("POST", "/api/projects", { name: "approval", assignment: "x", settings: { deliveryRequiresApproval: true } })).json()) as { id: string; settings: { deliveryRequiresApproval: boolean } };
      expect(proj.settings.deliveryRequiresApproval).toBe(true);
      expect((await call("POST", `/api/projects/${proj.id}/approve-delivery`)).status).toBe(409);
      expect((await call("PATCH", "/api/tasks/nope", { acceptanceCriteria: ["a"] })).status).toBe(404);
      const detail = (await (await call("GET", `/api/projects/${proj.id}`)).json()) as { tasks: Array<{ id: string; status: string }> };
      const open = detail.tasks.find((t) => t.status !== "RUNNING")!;
      expect((await call("PATCH", `/api/tasks/${open.id}`, { acceptanceCriteria: [""] })).status).toBe(400);
      expect((await call("PATCH", `/api/tasks/${open.id}`, { acceptanceCriteria: ["builds"], status: "COMPLETED" })).status).toBe(400);
      const patched = await call("PATCH", `/api/tasks/${open.id}`, { acceptanceCriteria: ["project builds"] });
      expect(patched.status).toBe(200);
      expect(((await patched.json()) as { acceptanceCriteria: string[] }).acceptanceCriteria).toEqual(["project builds"]);
      // Priority edits: implement/docs tasks only, clamped to the band, never for finished tasks.
      expect((await call("PATCH", `/api/tasks/${open.id}`, {})).status).toBe(400);
      expect((await call("PATCH", `/api/tasks/${open.id}`, { priority: 2.5 })).status).toBe(400);
      expect((await call("PATCH", `/api/tasks/${open.id}`, { priority: 60 })).status).toBe(409); // set-up task: fixed priority
      // All-or-nothing: a refused priority leaves the criteria in the same request unwritten (and unaudited).
      const auditBefore = cp.store.listAudit(proj.id, 100).length;
      expect((await call("PATCH", `/api/tasks/${open.id}`, { acceptanceCriteria: ["changed"], priority: 60 })).status).toBe(409);
      expect(cp.store.getTask(open.id)!.acceptanceCriteria).toEqual(["project builds"]);
      expect(cp.store.listAudit(proj.id, 100)).toHaveLength(auditBefore);
      const work = cp.orchestrator.addTask(cp.store.getProject(proj.id)!, { key: "feature", type: "implement", title: "Feature", priority: 50 });
      const raised = await call("PATCH", `/api/tasks/${work.id}`, { priority: 250 });
      expect(raised.status).toBe(200);
      expect(((await raised.json()) as { priority: number }).priority).toBe(100);
      cp.store.updateTask(work.id, { status: "COMPLETED" });
      expect((await call("PATCH", `/api/tasks/${work.id}`, { priority: 10 })).status).toBe(409);
      expect(cp.store.listAudit(proj.id, 100).map((a) => a.detail)).toContain("feature: priority 50 -> 100");
      const audit = (await (await call("GET", "/api/audit")).json()) as Array<{ action: string }>;
      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["catalog.role.create", "catalog.role.override", "catalog.role.reset", "catalog.skill.create", "providers.settings", "task.update"]));
    } finally {
      await cp.close();
      delete process.env.STUDIO_PORT;
    }
  });
});
