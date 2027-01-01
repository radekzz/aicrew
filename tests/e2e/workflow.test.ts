import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, ensureConfigFile, type StudioConfig } from "@aicrew/shared";
import { startControlPlane, type ControlPlane } from "@aicrew/control-plane";
import { WorkerRuntime } from "@aicrew/worker";
import { state } from "../fixtures/scripted-provider.ts";

/**
 * Full autonomous pipeline with a deterministic scripted provider:
 * bootstrap → analysis → architecture → planning → implement → review →
 * integrate → docs (injects a failing test) → quality FAILS (Scenario G) →
 * repair → review → integrate → quality passes → security review →
 * acceptance → delivery → retrospective → completed.
 * Also covers provider rate-limit fallback (Scenario D) and a control-plane
 * restart in the middle of the workflow (Scenario F).
 */

const repoRoot = resolve(import.meta.dirname, "../..");
const freePort = () =>
  new Promise<number>((res) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });

let home: string;
let projectsRoot: string;
let cfg: StudioConfig;
let cp: ControlPlane;
let worker: WorkerRuntime;
const SKETCH = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const quiet = { logger: false as const };
let completedId: string | null = null;

async function api<T>(path: string, body?: unknown, method?: string): Promise<T> {
  const r = await fetch(`${cfg.serverUrl}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs: number, label: string): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${label} ${last ? String(last) : ""}`);
}

beforeAll(async () => {
  // Workspace inside the home directory but outside credential paths.
  home = mkdtempSync(join(tmpdir(), "aicrew-e2e-"));
  process.env.STUDIO_HOME = home;
  process.env.STUDIO_PORT = String(await freePort());
  delete process.env.STUDIO_SERVER_URL;
  ensureConfigFile(home);
  cfg = loadConfig({ home, repoRoot });
  cfg.plugins = [join(repoRoot, "tests/fixtures/fake-a.ts"), join(repoRoot, "tests/fixtures/fake-b.ts")];
  cfg.maxConcurrentAgents = 2;
  // Never the real ~/aicrew-projects, and outside the studio home (projects never live in studio folders).
  projectsRoot = mkdtempSync(join(tmpdir(), "aicrew-e2e-projects-"));
  cfg.projectsDir = projectsRoot;
  cp = await startControlPlane(cfg, { ...quiet, tickMs: 500, dashboardDir: join(home, "no-dashboard") });
  worker = new WorkerRuntime({ ...cfg, workerId: "test-worker" }, (await import("pino")).default({ level: "silent" }));
  await worker.start();
}, 120_000);

afterAll(async () => {
  void (await import("@aicrew/shared"));
  await worker?.stop();
  await cp?.close();
  rmSync(home, { recursive: true, force: true });
  if (projectsRoot) rmSync(projectsRoot, { recursive: true, force: true });
});

describe("autonomous workflow (scripted provider)", () => {
  it("delivers a verified project, repairing an injected failing test and surviving a restart", async () => {
    const s = state();
    s.injectFailingTest = true;
    s.rateLimitOnce = { "fake-a": ["analysis"] };

    const project = await api<{ id: string; slug: string }>("/api/projects", {
      name: "slugify",
      assignment: "Create a tiny Node.js slugify library with unit tests and a README.",
      settings: {
        providerPreferences: ["fake-a", "fake-b"],
        disabledProviders: ["claude-code", "codex", "opencode", "ollama"],
        maxParallelTasks: 2,
        autonomy: { agentTimeoutMinutes: 5 },
      },
    });

    // Scenario D: analysis hits a rate limit on fake-a and falls back to fake-b.
    await waitFor(async () => {
      const d = await api<{ project: { phase: string } }>(`/api/projects/${project.id}`);
      return ["IMPLEMENTATION", "QUALITY", "REPAIR", "ACCEPTANCE", "DELIVERY", "DONE"].includes(d.project.phase);
    }, 150_000, "planning to finish");
    const analysisCalls = s.calls.filter((c) => c.type === "analysis");
    expect(analysisCalls[0].provider).toBe("fake-a");
    expect(analysisCalls.at(-1)!.provider).toBe("fake-b");

    // Scenario F: restart the control plane mid-workflow; state is restored from SQLite.
    await cp.close();
    cp = await startControlPlane(cfg, { ...quiet, tickMs: 500, dashboardDir: join(home, "no-dashboard") });

    const dump = async () => {
      const x = await api<{ project: unknown; tasks: Array<Record<string, unknown>>; events: Array<Record<string, unknown>>; executions: Array<Record<string, unknown>> }>(`/api/projects/${project.id}`);
      console.log(JSON.stringify(x.project).slice(0, 800));
      for (const t of x.tasks) console.log("TASK", t.key, t.type, t.status, t.attempts, String(t.blockedReason ?? "").slice(0, 300));
      for (const e of x.events.slice(0, 40)) console.log("EVT", e.type, String(e.message).slice(0, 300));
      for (const e of x.executions.slice(0, 15)) console.log("EXE", e.taskType, e.status, e.failureClass, String(e.error ?? "").slice(0, 600));
    };
    const final = await waitFor(async () => {
      const d = await api<{ project: { status: string; blocker: string | null } }>(`/api/projects/${project.id}`);
      if (d.project.status === "blocked") throw new Error(`blocked: ${d.project.blocker}`);
      return d.project.status === "completed" ? d : null;
    }, 150_000, "project completion").catch(async (e) => {
      await dump();
      throw e;
    });
    expect(final.project.status).toBe("completed");

    const d = await api<{
      tasks: Array<{ key: string; type: string; status: string }>;
      gates: Array<{ gate: string; status: string; cycle: number; summary: string }>;
      criteria: Array<{ id: string; status: string }>;
      events: Array<{ type: string; message: string }>;
      executions: Array<{ provider: string | null; status: string; taskType: string }>;
    }>(`/api/projects/${project.id}`);

    // Scenario G: cycle 1 unit tests failed, a repair task was created and cycle 2 passed.
    const unit1 = d.gates.find((g) => g.gate === "unit_tests" && g.cycle === 1);
    const unit2 = d.gates.find((g) => g.gate === "unit_tests" && g.cycle === 2);
    expect(unit1?.status).toBe("failed");
    expect(unit2?.status).toBe("passed");
    expect(d.tasks.find((t) => t.key === "q1-unit-tests")?.status).toBe("COMPLETED");
    expect(d.events.some((e) => e.type === "repair.created")).toBe(true);

    // Evidence-based gates and acceptance
    expect(d.criteria.find((c) => c.id === "AC1")?.status).toBe("verified");
    const latest = new Map(d.gates.map((g) => [g.gate, g]));
    expect(latest.get("documentation")?.status).toBe("passed");
    expect(latest.get("requirements")?.status).toBe("passed");
    expect(latest.get("code_review")?.status).toBe("passed");
    // Independent review happened for every code change
    expect(d.tasks.filter((t) => t.type === "review").length).toBeGreaterThanOrEqual(3);
    expect(d.events.some((e) => e.type === "provider.fallback")).toBe(true);
    expect(cp.store.listEvents(null, 500).filter((e) => e.type === "studio.recovered").length).toBeGreaterThanOrEqual(2);

    // The delivered repository is real: main contains the integrated work and tests pass.
    // New projects live in their own folder under the projects root.
    const repo = join(cfg.projectsDir, project.slug);
    expect(existsSync(join(cfg.workspacesDir, project.id, "repo"))).toBe(false);
    expect(existsSync(join(repo, "src/slugify.js"))).toBe(true); // main was fast-forwarded on delivery
    const log = spawnSync("git", ["log", "--oneline", "main"], { cwd: repo, encoding: "utf8" });
    expect(log.stdout).toMatch(/merge\(core\)/);
    const show = spawnSync("git", ["show", "main:test/extra.test.js"], { cwd: repo, encoding: "utf8" });
    expect(show.stdout).toContain("'a-b'");

    // Reports and memory survive on disk
    const memDir = join(cfg.dataDir, project.id, "project-memory");
    expect(readFileSync(join(memDir, "final-report.md"), "utf8")).toContain("unit_tests");
    expect(existsSync(join(memDir, "project-state.json"))).toBe(true);
    expect(existsSync(join(memDir, "retrospective.md"))).toBe(true);
    // No real AI provider was used.
    expect(d.executions.every((e) => !e.provider || e.provider.startsWith("fake-"))).toBe(true);
    void homedir;
    completedId = project.id;
  }, 600_000);

  it("an input reopens the delivered project: the triage adds a task without replanning, verification and delivery run again", async () => {
    expect(completedId).toBeTruthy();
    const id = completedId!;
    const s = state();
    s.triage = {
      decision: "add_tasks",
      summary: "One extra task covers the request.",
      tasks: [{ key: "changelog", title: "Changelog", description: "Add a changelog note", role: "backend-developer", acceptanceCriteria: ["notes/changelog.md exists"], dependsOn: ["core"], priority: 50, requiredCapabilities: [], complexity: "light", skills: [] }],
      criteria: null,
      question: null,
    };
    const before = await api<{ tasks: Array<{ key: string; status: string }> }>(`/api/projects/${id}`);
    const input = await api<{ seq: number; status: string }>(`/api/projects/${id}/inputs`, { text: "Please also keep a changelog.", attachments: [{ name: "changelog-format.md", content: "# Format\n\n- one line per change" }, { name: "sketch.png", content: SKETCH, encoding: "base64" }] });
    expect(input).toMatchObject({ seq: 1, status: "pending" });
    const final = await waitFor(async () => {
      const d = await api<{ project: { status: string; blocker: string | null }; inputs: Array<{ status: string; taskKeys: string[] }> }>(`/api/projects/${id}`);
      if (d.project.status === "blocked") throw new Error(`blocked: ${d.project.blocker}`);
      return d.project.status === "completed" && d.inputs[0]?.status === "applied" ? d : null;
    }, 150_000, "reopened project completion");
    expect(final.inputs[0].taskKeys).toEqual(["changelog"]);
    const d = await api<{ tasks: Array<{ key: string; type: string; status: string }>; events: Array<{ type: string }> }>(`/api/projects/${id}`);
    expect(d.tasks.find((t) => t.key === "changelog")?.status).toBe("COMPLETED");
    expect(d.tasks.find((t) => t.key === "input-1-triage")?.status).toBe("COMPLETED");
    // Nothing was cancelled or replanned: every task completed before is still completed.
    for (const t of before.tasks.filter((x) => x.status === "COMPLETED")) expect(d.tasks.find((x) => x.key === t.key)?.status).toBe("COMPLETED");
    expect(d.tasks.some((t) => t.key.startsWith("replan-"))).toBe(false);
    expect(d.events.map((e) => e.type)).toEqual(expect.arrayContaining(["project.input.received", "project.reopened", "project.input.triaged", "project.input.applied"]));
    expect(d.tasks.filter((t) => t.type === "quality").length).toBeGreaterThanOrEqual(3);
    // Later agents saw the input in their prompt, and it is in the requirements memory.
    expect(s.prompts?.changelog).toContain("Please also keep a changelog.");
    expect(s.prompts?.changelog).toContain("one line per change");
    // The worker downloaded the attached image with its lease and told the agent where it is.
    expect(s.prompts?.changelog).toMatch(/- input-1\/sketch\.png: \/.*\.studio\/tmp\/user-images\/input-1\/sketch\.png/);
    const memDir = join(cfg.dataDir, id, "project-memory");
    expect(readFileSync(join(memDir, "requirements.md"), "utf8")).toMatch(/## User input 1 \(/);
    const repo = join(cfg.projectsDir, (await api<{ project: { slug: string } }>(`/api/projects/${id}`)).project.slug);
    expect(existsSync(join(repo, "notes/changelog.md"))).toBe(true); // delivered to main again
  }, 400_000);
});
