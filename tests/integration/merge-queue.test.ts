import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { commitAll, ensureTaskWorktree, prepareRepository, type RepoLayout } from "@aicrew/git-manager";
import { executeTask } from "@aicrew/agent-runtime";
import { createAdapterRegistry } from "@aicrew/adapters";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import { ProviderRegistry, type AIProvider, type AgentExecutionRequest } from "@aicrew/provider-sdk";
import type { LeasedTask, WorkerRegistration } from "@aicrew/shared";

/**
 * The integration branch only receives states the studio validated: conflict tasks validate a clean
 * merge before reporting success, and integration validates the task branch combined with the
 * current integration head (merge queue) unless the branch already is exactly the validated state.
 */
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const repoRoot = resolve(import.meta.dirname, "../..");

// The project's test command: each side alone passes, both together are a regression.
// It also leaves a build artefact, which must never end up in a commit.
const CHECK = `const fs = require("node:fs");\nfs.writeFileSync("validation-artifact.txt", "x");\nif (fs.existsSync("a.txt") && fs.existsSync("b.txt")) { console.error("REGRESSION: a.txt and b.txt cannot coexist"); process.exit(1); }\nconsole.log("ok");\n`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-mq-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Each test runs several sandboxed validations: generous timeouts for loaded machines.
describe("worker: validation of combined states", { timeout: 180_000 }, () => {
  async function setup(): Promise<RepoLayout> {
    const l = await prepareRepository({ projectDir: join(dir, "ws"), origin: "new", sourcePath: join(dir, "repo"), projectName: "P" });
    writeFileSync(join(l.integrationPath, "check.cjs"), CHECK);
    await commitAll(l.integrationPath, "test: check");
    return l;
  }

  function harness(l: RepoLayout, agent: (req: AgentExecutionRequest) => void = () => {}, commands: Record<string, string> = { test: "node check.cjs" }) {
    const prompts: string[] = [];
    const logs: string[] = [];
    const fake: AIProvider = {
      id: "fake",
      name: "fake",
      getCapabilities: async () => ({}) as never,
      checkAvailability: async () => ({}) as never,
      cancel: async () => {},
      getUsage: async () => ({}) as never,
      execute: async (req: AgentExecutionRequest) => {
        prompts.push(req.prompt);
        agent(req);
        return { status: "succeeded", output: { summary: "done" }, text: "", sessionId: null, failureClass: null, error: null, retryAfterMs: null, usage: null, durationMs: 1 };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(fake);
    const lease = (type: string, input: Record<string, unknown> = {}, mode = "code") =>
      ({
        executionId: `e-${Math.random()}`,
        leaseToken: "t",
        leaseExpiresAt: Date.now() + 60_000,
        task: { id: "task1", key: type === "conflict" ? "feat-cf1" : "feat-int1", type, title: "Feature", description: "", role: null, attempt: 1, branch: "studio/task/feat", baseBranch: null, input: { worktreeKey: "feat", targetTaskId: "feat-id", ...input } },
        project: { id: "ws", name: "P", repoPath: l.repoPath, repoOrigin: "new", sourcePath: null, repositoryUrl: null, gitRemote: null, integrationBranch: "studio/integration", adapter: "generic", commands, autonomy: {} as never },
        protectedPaths: [],
        agent: type === "conflict" ? { provider: "fake", model: null, mode, systemPrompt: "s", prompt: "fix it", outputSchema: null, timeoutMs: 60_000, allowNetwork: false, resumeSessionId: null, mcpServers: [] } : null,
      }) as unknown as LeasedTask;
    const deps = async () => ({ providers, adapters: await createAdapterRegistry(), workspacesDir: dir, artifactsDir: join(dir, "art"), workerCapabilities: [], log: (_s: string, t: string) => void logs.push(t), signal: new AbortController().signal });
    return { prompts, logs, lease, deps };
  }

  /** Task branch with b.txt, integration branch with a.txt: merges cleanly, the combination fails the test command. */
  async function regression(l: RepoLayout) {
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "b.txt"), "b\n");
    await commitAll(wt.path, "feat: b");
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    return wt;
  }

  it("conflict task: a clean merge whose validation fails is not a success; the agent fixes the combined result", async () => {
    const l = await setup();
    const wt = await regression(l);
    const h = harness(l, (req) => unlinkSync(join(req.cwd, "b.txt")));
    const r = await executeTask(h.lease("conflict"), await h.deps());
    expect(h.prompts).toHaveLength(1); // the agent ran instead of an unvalidated success
    expect(h.prompts[0]).toMatch(/merged into your task branch without conflicts, but the studio's validation of the combined result FAILED/);
    expect(h.prompts[0]).toMatch(/REGRESSION: a\.txt and b\.txt cannot coexist/);
    expect(r.status).toBe("succeeded");
    expect(r.gates.find((x) => x.gate === "unit_tests")?.status).toBe("passed");
    expect(r.commit).toBe(g(wt.path, "rev-parse", "HEAD"));
    expect(existsSync(join(wt.path, "a.txt"))).toBe(true);
    // Validation artefacts are removed, never committed.
    expect(g(wt.path, "ls-tree", "-r", "--name-only", "HEAD")).not.toMatch(/validation-artifact/);
    expect(existsSync(join(wt.path, "validation-artifact.txt"))).toBe(false);
  });

  it("conflict task: the state whose validation already failed is not validated again; the agent runs at once", async () => {
    const l = await setup();
    const wt = await regression(l);
    const h = harness(l, (req) => unlinkSync(join(req.cwd, "b.txt")));
    // The integration found the combination failing and left it on the task branch.
    const i = await executeTask(h.lease("integrate", { validatedCommit: null }), await h.deps());
    expect((i.output as Record<string, unknown>).status).toBe("validation_failed");
    expect(existsSync(join(wt.path, "validation-artifact.txt"))).toBe(false);
    const failedCommit = g(wt.path, "rev-parse", "HEAD");
    h.logs.length = 0;
    const r = await executeTask(h.lease("conflict", { failedCommit, combinationFailure: "REGRESSION recorded" }), await h.deps());
    expect(h.logs.some((x) => /validating the combined state/.test(x))).toBe(false);
    expect(h.logs.some((x) => /whose studio validation already failed/.test(x))).toBe(true);
    expect(h.prompts[0]).toMatch(/validation of this exact combined state \([0-9a-f]{10}\) FAILED earlier/);
    expect(h.prompts[0]).toMatch(/the validation output is in this prompt/);
    expect(r.status).toBe("succeeded"); // the post-agent validation still decides
    expect(r.gates.find((x) => x.gate === "unit_tests")?.status).toBe("passed");

    // Without recorded output the agent is told to find the failure itself, not that it is in the prompt.
    await executeTask(h.lease("conflict", { failedCommit: g(wt.path, "rev-parse", "HEAD") }), await h.deps());
    expect(h.prompts[1]).toMatch(/its output is not available here/);

    // A different head (the integration branch moved) is validated again.
    writeFileSync(join(l.integrationPath, "d.txt"), "d\n");
    await commitAll(l.integrationPath, "feat: d");
    h.logs.length = 0;
    const r2 = await executeTask(h.lease("conflict", { failedCommit }), await h.deps());
    expect(h.logs.some((x) => /validating the combined state/.test(x))).toBe(true);
    expect(r2.status).toBe("succeeded");
  });

  it("validation side effects: companion files next to tracked paths are reported with their content, rewritten tracked files restored", async () => {
    const l = await setup();
    const gen = [
      `const fs = require("node:fs");`,
      `fs.writeFileSync("a.txt.meta", "fileFormatVersion: 2\\nguid: 0123456789abcdef\\n");`, // companion of a tracked file
      `fs.writeFileSync("Assets.meta", "guid: feedbeef\\n");`, // companion of a tracked directory
      `fs.writeFileSync("orphan.meta", "guid: none\\n");`, // no tracked counterpart: removed silently
      `fs.writeFileSync("big.txt.meta", "fileFormatVersion: 2\\nguid: abcabc\\n" + "importerSetting: 1\\n".repeat(200));`, // long: only its format version and guid lines
      `fs.writeFileSync("stamp.txt", "rewritten by the tool\\n");`, // tracked file rewritten by the tool
    ].join("\n");
    writeFileSync(join(l.integrationPath, "gen.cjs"), gen);
    execFileSync("mkdir", ["-p", join(l.integrationPath, "Assets")]);
    writeFileSync(join(l.integrationPath, "Assets", "x.txt"), "x\n");
    writeFileSync(join(l.integrationPath, "stamp.txt"), "committed\n");
    writeFileSync(join(l.integrationPath, "big.txt"), "big\n");
    await commitAll(l.integrationPath, "chore: tooling");
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    await commitAll(wt.path, "feat: c");
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const h = harness(l, () => {}, { test: "node gen.cjs" });
    const r = await executeTask(h.lease("conflict"), await h.deps());
    expect(r.status).toBe("succeeded");
    const warnings = String((r.output as Record<string, unknown>).studioWarnings);
    expect(warnings).toMatch(/a\.txt\.meta\nfileFormatVersion: 2\nguid: 0123456789abcdef/);
    expect(warnings).toMatch(/Assets\.meta\nguid: feedbeef/);
    expect(warnings).not.toMatch(/orphan\.meta/);
    expect(warnings).toMatch(/big\.txt\.meta\nfileFormatVersion: 2\nguid: abcabc\n\(only the format version and guid lines are shown/);
    expect(warnings).not.toMatch(/importerSetting/);
    expect(warnings).toMatch(/## Companion files missing from the branch[\s\S]*## Tracked files rewritten by the validation \(informational\)/);
    expect(warnings).toMatch(/rewrote 1 committed file[\s\S]*- stamp\.txt[\s\S]*-committed\n\+rewritten by the tool/);
    for (const f of ["a.txt.meta", "Assets.meta", "orphan.meta", "big.txt.meta"]) expect(existsSync(join(wt.path, f))).toBe(false);
    expect(g(wt.path, "status", "--porcelain")).toBe(""); // stamp.txt restored, nothing left behind
  });

  it("a tracked file the validation rewrote and the studio cannot restore is an infrastructure failure, not a success", async () => {
    const l = await setup();
    const gen = `const fs = require("node:fs");\nfs.writeFileSync("locked/f.txt", "rewritten\\n");\nfs.chmodSync("locked", 0o555);\n`;
    writeFileSync(join(l.integrationPath, "gen.cjs"), gen);
    execFileSync("mkdir", ["-p", join(l.integrationPath, "locked")]);
    writeFileSync(join(l.integrationPath, "locked", "f.txt"), "committed\n");
    await commitAll(l.integrationPath, "chore: tooling");
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    await commitAll(wt.path, "feat: c");
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const h = harness(l, () => {}, { test: "node gen.cjs" });
    try {
      const r = await executeTask(h.lease("conflict"), await h.deps());
      expect(r.status).toBe("failed");
      expect(r.failureClass).toBe("infrastructure_failure");
      expect(r.error).toMatch(/could not restore 1 tracked file\(s\) modified by the studio validation \(locked\/f\.txt\)/);
    } finally {
      execFileSync("chmod", ["-R", "u+w", join(wt.path, "locked")]);
    }
  });

  it("conflict task: a docs target uses the docs validation subset; a non-code agent fails before touching the branch", async () => {
    const l = await setup();
    const wt = await regression(l);
    const head = g(wt.path, "rev-parse", "HEAD");
    const h = harness(l);
    const nc = await executeTask(h.lease("conflict", {}, "plan"), await h.deps());
    expect(nc.status).toBe("failed");
    expect(nc.error).toMatch(/code mode/);
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head);

    const r = await executeTask(h.lease("conflict", { docsOnly: true }), await h.deps());
    expect(h.prompts).toHaveLength(0);
    expect(r.status).toBe("succeeded");
    expect(r.gates.find((x) => x.gate === "unit_tests")).toBeUndefined();
  });

  it("conflict task: when the agent does not fix the combined result the attempt fails with the validation output", async () => {
    const l = await setup();
    await regression(l);
    const h = harness(l);
    const r = await executeTask(h.lease("conflict"), await h.deps());
    expect(h.prompts).toHaveLength(1);
    expect(r.status).toBe("failed");
    expect(r.failureClass).toBe("implementation_bug");
    expect(String((r.output as Record<string, unknown>).validationOutput)).toMatch(/REGRESSION/);
    // A retry merges cleanly again (already up to date) and still is not a success without the agent.
    const r2 = await executeTask(h.lease("conflict"), await h.deps());
    expect(h.prompts).toHaveLength(2);
    expect(r2.status).toBe("failed");
  });

  it("conflict task: a clean merge that passes validation succeeds with gates and no agent run", async () => {
    const l = await setup();
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    await commitAll(wt.path, "feat: c");
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const h = harness(l);
    const r = await executeTask(h.lease("conflict"), await h.deps());
    expect(h.prompts).toHaveLength(0);
    expect(r.status).toBe("succeeded");
    expect(r.summary).toMatch(/studio validation passed/);
    expect(r.gates.find((x) => x.gate === "unit_tests")?.status).toBe("passed");
    expect(r.commit).toBe(g(wt.path, "rev-parse", "HEAD"));
  });

  it("integrate: a branch behind the integration head whose combination fails is not merged", async () => {
    const l = await setup();
    const wt = await regression(l);
    const before = g(l.integrationPath, "rev-parse", "HEAD");
    const h = harness(l);
    const r = await executeTask(h.lease("integrate", { validatedCommit: g(wt.path, "rev-parse", "HEAD") }), await h.deps());
    expect(r.status).toBe("succeeded");
    const out = r.output as Record<string, unknown>;
    expect(out.status).toBe("validation_failed");
    expect(String(out.validationOutput)).toMatch(/REGRESSION/);
    expect(g(l.integrationPath, "rev-parse", "HEAD")).toBe(before); // nothing reached the integration branch
    expect(r.commit).toBe(g(wt.path, "rev-parse", "HEAD")); // the failed combined state, now on the task branch
    expect(g(wt.path, "merge-base", "--is-ancestor", before, "HEAD")).toBe("");
  });

  it("a validation interrupted by a worker stop is a cancellation, never a failed combination or a charged attempt", async () => {
    const l = await setup();
    const wt = await regression(l);
    const before = g(l.integrationPath, "rev-parse", "HEAD");
    const h = harness(l);
    const ac = new AbortController();
    ac.abort(); // e.g. the worker stops while the validation runs or waits for the Unity lock
    const r = await executeTask(h.lease("integrate", { validatedCommit: g(wt.path, "rev-parse", "HEAD") }), { ...(await h.deps()), signal: ac.signal });
    expect(r.status).toBe("cancelled");
    expect(r.failureClass).toBe("cancelled");
    expect(g(l.integrationPath, "rev-parse", "HEAD")).toBe(before);
    const c = await executeTask(h.lease("conflict"), { ...(await h.deps()), signal: ac.signal });
    expect(c.status).toBe("cancelled");
  });

  it("integrate: a branch behind the integration head whose combination passes is merged as the validated tree", async () => {
    const l = await setup();
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    writeFileSync(join(wt.path, "leftover.txt"), "not reviewed\n"); // uncommitted: not part of the reviewed work
    await commitAll(wt.path, "feat: c");
    writeFileSync(join(wt.path, "leftover.txt"), "changed after review\n");
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const h = harness(l);
    const r = await executeTask(h.lease("integrate", { validatedCommit: g(wt.path, "rev-parse", "HEAD") }), await h.deps());
    expect((r.output as Record<string, unknown>).status).toBe("merged");
    expect(r.gates.find((x) => x.gate === "unit_tests")?.status).toBe("passed");
    const branchHead = g(l.repoPath, "rev-parse", "studio/task/feat");
    expect(g(l.integrationPath, "rev-parse", "HEAD^{tree}")).toBe(g(l.repoPath, "rev-parse", `${branchHead}^{tree}`));
    expect(g(l.integrationPath, "show", "HEAD:leftover.txt")).toBe("not reviewed");
    expect(existsSync(join(l.integrationPath, "a.txt")) && existsSync(join(l.integrationPath, "c.txt"))).toBe(true);
  });

  it("integrate: an up-to-date branch at its validated commit is merged without validating again; otherwise it is validated", async () => {
    const l = await setup();
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "b.txt"), "b\n"); // would fail validation: proves none runs
    await commitAll(wt.path, "feat: b");
    const head = g(wt.path, "rev-parse", "HEAD");
    const h = harness(l);

    // No passed validation recorded for the head: validated, and the failure keeps it out.
    const unvalidated = await executeTask(h.lease("integrate", { validatedCommit: null }), await h.deps());
    expect((unvalidated.output as Record<string, unknown>).status).toBe("validation_failed");

    const r = await executeTask(h.lease("integrate", { validatedCommit: head }), await h.deps());
    expect((r.output as Record<string, unknown>).status).toBe("merged");
    expect(r.commands).toHaveLength(0);
    expect(r.gates).toHaveLength(0);
    expect(g(l.integrationPath, "rev-parse", "HEAD^2")).toBe(head);
  });

  it("integrate: an up-to-date branch without a passed validation is validated as committed, without worktree leftovers", async () => {
    const l = await setup();
    writeFileSync(join(l.integrationPath, "a.txt"), "a\n");
    await commitAll(l.integrationPath, "feat: a");
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    await commitAll(wt.path, "feat: c");
    writeFileSync(join(wt.path, "b.txt"), "unreviewed leftover\n"); // would fail validation if it were validated
    const head = g(wt.path, "rev-parse", "HEAD");
    const h = harness(l);
    const r = await executeTask(h.lease("integrate", { validatedCommit: null }), await h.deps());
    expect((r.output as Record<string, unknown>).status).toBe("merged");
    expect(r.gates.find((x) => x.gate === "unit_tests")?.status).toBe("passed");
    expect(g(l.integrationPath, "rev-parse", "HEAD^2")).toBe(head);
    expect(existsSync(join(l.integrationPath, "b.txt"))).toBe(false);
    expect(g(l.repoPath, "for-each-ref", "--format=%(refname)", "refs/studio/abandoned/")).toMatch(/refs\/studio\/abandoned\/feat-\d+/);
  });

  it("integrate: a conflicting combination is reported as before and leaves the task branch unchanged", async () => {
    const l = await setup();
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "README.md"), "# mine\n");
    await commitAll(wt.path, "docs: mine");
    writeFileSync(join(l.integrationPath, "README.md"), "# theirs\n");
    await commitAll(l.integrationPath, "docs: theirs");
    const head = g(wt.path, "rev-parse", "HEAD");
    const h = harness(l);
    const r = await executeTask(h.lease("integrate", { validatedCommit: head }), await h.deps());
    expect(r.output).toMatchObject({ status: "conflict", conflicts: ["README.md"] });
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head);
    expect(g(wt.path, "status", "--porcelain")).toBe("");
  });
});

describe("engine: merge queue bookkeeping", () => {
  let store: Store;
  let orch: Orchestrator;
  const worker: WorkerRegistration = {
    workerId: "w",
    platform: "darwin",
    architecture: "arm64",
    memoryGB: 16,
    capabilities: ["git", "nodejs"],
    maxConcurrentAgents: 4,
    providers: [{ id: "fake", installed: true, authenticated: "yes", available: true, traits: { codeEditing: true, structured: true, maxComplexity: 3, vision: true } }],
    workspacesDir: "/tmp/ws",
    priority: 0,
    schedule: [],
    resources: { cpuCount: 8, loadAvg1: 1, memoryTotalMB: 16000, memoryFreeMB: 8000, diskFreeGB: 100 },
  };
  const report = { summary: "done", filesChanged: ["a.js"], testsAdded: [], incomplete: [], rootCause: null, notes: "" };
  const passed = [{ gate: "unit_tests" as const, status: "passed" as const, summary: "ok" }];
  const failedGates = [{ gate: "unit_tests" as const, status: "failed" as const, summary: "1 failed" }];
  const completion = (leaseToken: string, output: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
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
    ...extra,
  });

  beforeEach(() => {
    store = new Store(join(dir, "db.sqlite"));
    orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), leaseTtlMs: 60_000, workerOfflineMs: 60_000 });
  });
  afterEach(() => store.close());

  function inImplementation() {
    orch.registerWorker(worker);
    orch.setWorkerLimit("w", 4);
    const p = orch.createProject({ name: "p", assignment: "build something", settings: { providerPreferences: ["fake"] } });
    for (const t of store.listTasks(p.id)) store.updateTask(t.id, { status: "COMPLETED" });
    store.updateProject(p.id, { phase: "IMPLEMENTATION" });
    return store.getProject(p.id)!;
  }
  const leaseAll = () => {
    const pid = store.listProjects()[0].id;
    for (const t of store.listTasks(pid)) if (t.notBefore) store.updateTask(t.id, { notBefore: 0 });
    orch.advance(pid);
    return orch.lease("w", 4);
  };
  const leaseKey = (key: string) => {
    const l = leaseAll().find((x) => x.task.key === key);
    expect(l, `lease ${key}`).toBeTruthy();
    return l!;
  };

  it("a failing combination creates a fix task with the output; the target and its dependants wait; the fix's validated commit is integrated", () => {
    const p = inImplementation();
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    orch.addTask(p, { key: "next", type: "implement", title: "Next", dependencies: ["feat"] });
    let l = leaseKey("feat");
    orch.complete(l.executionId, completion(l.leaseToken, report, { commit: "c1", gates: passed }));
    l = leaseKey("feat-review1");
    orch.complete(l.executionId, completion(l.leaseToken, { approve: true, summary: "ok", findings: [] }));
    l = leaseKey("feat-int1");
    expect(l.task.input).toMatchObject({ validatedCommit: "c1", docsOnly: false });
    orch.complete(l.executionId, completion(l.leaseToken, { status: "validation_failed", sha: null, conflicts: [], message: "studio validation failed: unit_tests failed", validationOutput: "REGRESSION in combined state" }, { commit: "c2", gates: failedGates }));

    const feat = store.getTaskByKey(p.id, "feat")!;
    expect(feat.status).not.toBe("COMPLETED");
    expect(feat.input.branchValidation).toMatchObject({ commit: "c2", passed: false });
    expect(feat.input.regressionFixes).toBe(1);
    expect(store.getTaskByKey(p.id, "next")!.status).toBe("PENDING");
    const cf = store.getTaskByKey(p.id, "feat-cf1")!;
    expect(cf.type).toBe("conflict");
    expect(cf.input.combinationFailure).toBe("REGRESSION in combined state");

    l = leaseKey("feat-cf1");
    expect(l.agent?.prompt).toMatch(/combined with the integration branch failed[\s\S]*REGRESSION in combined state/);
    orch.complete(l.executionId, completion(l.leaseToken, report, { commit: "c3", gates: passed }));
    l = leaseKey("feat-review2");
    orch.complete(l.executionId, completion(l.leaseToken, { approve: true, summary: "ok", findings: [] }));
    l = leaseKey("feat-int2");
    expect(l.task.input.validatedCommit).toBe("c3");
    orch.complete(l.executionId, completion(l.leaseToken, { status: "merged", sha: "m1" }, { commit: "m1", gates: passed }));
    expect(store.getTaskByKey(p.id, "feat")!.status).toBe("COMPLETED");
    orch.advance(p.id);
    expect(store.getTaskByKey(p.id, "next")!.status).toBe("READY");
  });

  it("validation warnings reach the next agent and the reviewer; blocked-only validations record no result", () => {
    const p = inImplementation();
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    let l = leaseKey("feat");
    orch.complete(l.executionId, completion(l.leaseToken, { ...report, studioWarnings: "companion files: --- a.txt.meta\nguid: 0123" }, { commit: "c1", gates: passed }));
    const feat = store.getTaskByKey(p.id, "feat")!;
    expect(feat.status).toBe("REVIEW_REQUIRED"); // the strict report schema did not reject the extra field
    expect(feat.input.studioWarnings).toMatch(/a\.txt\.meta/);
    expect(store.listEvents(p.id, 300, ["validation.warning"]).length > 0).toBe(true);
    l = leaseKey("feat-review1");
    expect(l.agent?.prompt).toMatch(/Studio validation warnings for this branch[\s\S]*informational[\s\S]*ONLY for files under "Companion files missing from the branch"[\s\S]*intentionally not committed[\s\S]*Never report a finding[\s\S]*guid: 0123/);
    orch.complete(l.executionId, completion(l.leaseToken, { approve: false, summary: "commit the meta file", findings: [{ severity: "major", title: "missing meta", file: "a.txt.meta", line: null, description: "d", evidence: "e", suggestion: "s", blocking: true }] }));
    l = leaseKey("feat-fix1");
    expect(l.agent?.prompt).toMatch(/Studio validation warnings for this branch[\s\S]*commit them with the generated content[\s\S]*only if it is the intended canonical form/);
    // Only blocked gates: neither passed nor failed is recorded; a clean validation clears the warnings.
    orch.complete(l.executionId, { ...completion(l.leaseToken, { ...report, validationOutput: "no tool" }, { commit: "c2", gates: [{ gate: "build", status: "blocked", summary: "no tool" }] }), status: "failed", failureClass: "environment_failure", error: "studio validation failed: build blocked" });
    expect(store.getTaskByKey(p.id, "feat")!.input.branchValidation).toMatchObject({ commit: "c1", passed: true });
    expect(store.getTaskByKey(p.id, "feat")!.input.studioWarnings).toBeUndefined();
  });

  it("the regression fix budget blocks the target with the gate summary only and restarts after the block", () => {
    const p = inImplementation();
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature", requiredCaps: ["nodejs"] });
    let l = leaseKey("feat");
    orch.complete(l.executionId, completion(l.leaseToken, report, { commit: "c1", gates: passed }));
    l = leaseKey("feat-review1");
    orch.complete(l.executionId, completion(l.leaseToken, { approve: true, summary: "ok", findings: [] }));
    expect(store.getTaskByKey(p.id, "feat-int1")!.requiredCaps).toEqual(["nodejs"]);
    l = leaseKey("feat-int1");
    const feat = store.getTaskByKey(p.id, "feat")!;
    store.updateTask(feat.id, { input: { ...feat.input, regressionFixes: store.getProject(p.id)!.settings.autonomy.maxReviewCycles } });
    orch.complete(l.executionId, completion(l.leaseToken, { status: "validation_failed", sha: null, conflicts: [], message: "studio validation failed: unit_tests failed", validationOutput: "HUGE OUTPUT ".repeat(500) }, { commit: "c2", gates: failedGates }));
    const blocked = store.getTaskByKey(p.id, "feat")!;
    expect(blocked.status).toBe("BLOCKED");
    expect(blocked.blockedReason).toMatch(/unit_tests failed/);
    expect(blocked.blockedReason).not.toMatch(/HUGE OUTPUT/);
    expect(blocked.input.regressionFixes).toBeUndefined(); // a resume or retry starts a fresh budget
    expect(store.getTaskByKey(p.id, "feat-cf1")).toBeFalsy();
    expect(JSON.stringify(store.getTaskByKey(p.id, "feat-int1")!.result)).toMatch(/HUGE OUTPUT/);
  });

  it("a failed validation on the branch is never offered as the validated commit; a conflict task gets it as failedCommit", () => {
    const p = inImplementation();
    orch.addTask(p, { key: "feat", type: "implement", title: "Feature" });
    let l = leaseKey("feat");
    orch.complete(l.executionId, { ...completion(l.leaseToken, { ...report, validationOutput: "boom" }, { commit: "c1", gates: failedGates }), status: "failed", failureClass: "implementation_bug", error: "studio validation failed" });
    expect(store.getTaskByKey(p.id, "feat")!.input.branchValidation).toMatchObject({ commit: "c1", passed: false });
    const feat = store.getTaskByKey(p.id, "feat")!;
    store.updateTask(feat.id, { status: "TESTING" });
    orch.addTask(store.getProject(p.id)!, { key: "feat-int1", type: "integrate", title: "Integrate feat", branch: feat.branch, input: { targetTaskId: feat.id, worktreeKey: "feat" } });
    l = leaseKey("feat-int1");
    expect(l.task.input.validatedCommit).toBeNull();
    orch.complete(l.executionId, completion(l.leaseToken, { status: "conflict", conflicts: ["a.js"] }));
    l = leaseKey("feat-cf1");
    expect(l.task.input).toMatchObject({ failedCommit: "c1", docsOnly: false });
  });

  it("integrations of one project are serialized", () => {
    const p = inImplementation();
    for (const k of ["a", "b"]) {
      const t = orch.addTask(p, { key: k, type: "implement", title: k });
      store.updateTask(t.id, { status: "TESTING" });
      orch.addTask(store.getProject(p.id)!, { key: `${k}-int1`, type: "integrate", title: `Integrate ${k}`, input: { targetTaskId: t.id, worktreeKey: k } });
    }
    const first = leaseAll().filter((x) => x.task.type === "integrate");
    expect(first).toHaveLength(1);
    expect(leaseAll().filter((x) => x.task.type === "integrate")).toHaveLength(0);
    orch.complete(first[0].executionId, completion(first[0].leaseToken, { status: "merged", sha: "m1" }));
    expect(leaseAll().filter((x) => x.task.type === "integrate")).toHaveLength(1);
  });
});
