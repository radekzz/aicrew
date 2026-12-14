import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { commitAll, conflictMarkerFiles, ensureTaskWorktree, prepareRepository, syncTaskBranchWithBase } from "@aicrew/git-manager";
import { executeTask } from "@aicrew/agent-runtime";
import { createAdapterRegistry } from "@aicrew/adapters";
import { ProviderRegistry, type AIProvider, type AgentExecutionRequest } from "@aicrew/provider-sdk";
import type { LeasedTask } from "@aicrew/shared";

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Reused task branches created before earlier work was integrated (e.g. before the scaffold) are
 * brought up to date with the integration branch before an agent works on them.
 */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-gitsync-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("task branch sync with the integration branch", () => {
  it("fast-forwards branches without own commits, merges into branches with commits, leaves conflicts for the agent", async () => {
    const l = await prepareRepository({ projectDir: join(dir, "ws"), origin: "new", sourcePath: join(dir, "repo"), projectName: "Sample" });
    // Branches created from the initial commit, before the scaffold was integrated.
    const core = await ensureTaskWorktree(l, "core-economy");
    const spec = await ensureTaskWorktree(l, "spec-import");
    const clash = await ensureTaskWorktree(l, "clash");
    writeFileSync(join(spec.path, "spec.txt"), "spec work\n");
    await commitAll(spec.path, "feat: spec import");
    writeFileSync(join(clash.path, "README.md"), "# mine\n");
    await commitAll(clash.path, "docs: mine");

    // The scaffold is integrated afterwards.
    writeFileSync(join(l.integrationPath, "ProjectVersion.txt"), "m_EditorVersion: 6000.3.0f1\n");
    writeFileSync(join(l.integrationPath, "README.md"), "# scaffold\n");
    await commitAll(l.integrationPath, "feat: scaffold");

    // A reused worktree is returned as-is ...
    expect((await ensureTaskWorktree(l, "core-economy")).created).toBe(false);
    expect(existsSync(join(core.path, "ProjectVersion.txt"))).toBe(false);

    // ... and synced before the agent runs.
    expect((await syncTaskBranchWithBase(core.path, l.repoPath)).action).toBe("fast-forwarded");
    expect(readFileSync(join(core.path, "ProjectVersion.txt"), "utf8")).toContain("m_EditorVersion");

    const s = await syncTaskBranchWithBase(spec.path, l.repoPath);
    expect(s).toMatchObject({ action: "merged", ownCommits: 1 });
    expect(existsSync(join(spec.path, "ProjectVersion.txt"))).toBe(true);
    expect(readFileSync(join(spec.path, "spec.txt"), "utf8")).toBe("spec work\n");

    const c = await syncTaskBranchWithBase(clash.path, l.repoPath);
    expect(c.action).toBe("conflict");
    expect(c.conflicts).toEqual(["README.md"]);
    expect(readFileSync(join(clash.path, "README.md"), "utf8")).toMatch(/^<<<<<<< /m);

    // Idempotent: an up-to-date branch is left alone.
    expect((await syncTaskBranchWithBase(core.path, l.repoPath)).action).toBe("up-to-date");
    expect((await syncTaskBranchWithBase(spec.path, l.repoPath)).action).toBe("up-to-date");
  });
});

describe("unresolved merges and leftovers", () => {
  async function setup() {
    const l = await prepareRepository({ projectDir: join(dir, "ws"), origin: "new", sourcePath: join(dir, "repo"), projectName: "P" });
    return l;
  }

  it("keeps an interrupted conflicting merge, reports it again and never commits markers", async () => {
    const l = await setup();
    const wt = await ensureTaskWorktree(l, "clash");
    writeFileSync(join(wt.path, "README.md"), "# mine\n");
    await commitAll(wt.path, "docs: mine");
    writeFileSync(join(l.integrationPath, "README.md"), "# theirs\n");
    await commitAll(l.integrationPath, "docs: theirs");

    expect((await syncTaskBranchWithBase(wt.path, l.repoPath)).action).toBe("conflict");
    const head = g(wt.path, "rev-parse", "HEAD");
    // The attempt is interrupted after unrelated work; the conflict is still unresolved.
    writeFileSync(join(wt.path, "other.txt"), "partial work\n");

    const again = await syncTaskBranchWithBase(wt.path, l.repoPath);
    expect(again).toMatchObject({ action: "conflict", conflicts: ["README.md"] });
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head); // nothing committed
    expect(g(wt.path, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toMatch(/^[0-9a-f]{40}$/);
    expect(await conflictMarkerFiles(wt.path)).toEqual(["README.md"]);

    // Once resolved (even without `git add`), the merge is finished and the branch is up to date.
    writeFileSync(join(wt.path, "README.md"), "# mine and theirs\n");
    expect((await syncTaskBranchWithBase(wt.path, l.repoPath)).action).toBe("up-to-date");
    expect(g(wt.path, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
  });

  it("marker detection needs a real conflict block in a file the task changed", async () => {
    const l = await setup();
    writeFileSync(join(l.integrationPath, "guide.md"), "<<<<<<< ours\n=======\n>>>>>>> theirs\n"); // base content, not the task's
    await commitAll(l.integrationPath, "docs: guide");
    const wt = await ensureTaskWorktree(l, "t");
    writeFileSync(join(wt.path, "notes.md"), "a line starting with <<<<<<< only\n");
    writeFileSync(join(wt.path, "rule.md"), "=======\n");
    expect(await conflictMarkerFiles(wt.path)).toEqual([]);
    writeFileSync(join(wt.path, "app.js"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> studio/integration\n");
    expect(await conflictMarkerFiles(wt.path)).toEqual(["app.js"]);
  });

  it("a branch without own commits saves leftovers to a backup ref before resetting; with own commits they are committed and merged", async () => {
    const l = await setup();
    const bare = await ensureTaskWorktree(l, "bare");
    const own = await ensureTaskWorktree(l, "own");
    writeFileSync(join(own.path, "mine.txt"), "committed\n");
    await commitAll(own.path, "feat: mine");
    writeFileSync(join(l.integrationPath, "scaffold.txt"), "scaffold\n");
    await commitAll(l.integrationPath, "feat: scaffold");
    // Leftovers of interrupted attempts (tracked change + untracked file + ignored cache).
    for (const p of [bare.path, own.path]) {
      writeFileSync(join(p, "half.txt"), "half done\n");
      writeFileSync(join(p, ".gitignore"), "Library/\n");
    }
    execFileSync("mkdir", ["-p", join(bare.path, "Library")]);
    writeFileSync(join(bare.path, "Library", "cache.bin"), "x");

    const s = await syncTaskBranchWithBase(bare.path, l.repoPath);
    expect(s.action).toBe("fast-forwarded");
    expect(s.abandonedRef).toMatch(/^refs\/studio\/abandoned\/bare-\d+$/);
    expect(g(bare.path, "rev-parse", "HEAD")).toBe(g(l.integrationPath, "rev-parse", "HEAD"));
    expect(existsSync(join(bare.path, "half.txt"))).toBe(false);
    expect(existsSync(join(bare.path, "Library", "cache.bin"))).toBe(true); // ignored caches stay
    expect(g(bare.path, "show", `${s.abandonedRef}:half.txt`)).toBe("half done");

    const o = await syncTaskBranchWithBase(own.path, l.repoPath);
    expect(o).toMatchObject({ action: "merged", ownCommits: 1 });
    expect(o.abandonedRef).toBeUndefined();
    expect(readFileSync(join(own.path, "half.txt"), "utf8")).toBe("half done\n");
    expect(existsSync(join(own.path, "scaffold.txt"))).toBe(true);
  });

  it("an agent turn that leaves conflict markers fails and commits nothing; the next attempt is told again", async () => {
    const l = await setup();
    const wt = await ensureTaskWorktree(l, "feat");
    writeFileSync(join(wt.path, "README.md"), "# mine\n");
    await commitAll(wt.path, "docs: mine");
    writeFileSync(join(l.integrationPath, "README.md"), "# theirs\n");
    await commitAll(l.integrationPath, "docs: theirs");
    const head = g(wt.path, "rev-parse", "HEAD");

    const prompts: string[] = [];
    const fake: AIProvider = {
      id: "fake",
      name: "fake",
      getCapabilities: async () => ({}) as never,
      checkAvailability: async () => ({}) as never,
      cancel: async () => {},
      getUsage: async () => ({}) as never,
      execute: async (req: AgentExecutionRequest) => {
        prompts.push(req.prompt);
        writeFileSync(join(req.cwd, "feature.js"), "export const x = 1;\n"); // works, ignores the conflict
        return { status: "succeeded", output: { summary: "done" }, text: "", sessionId: null, failureClass: null, error: null, retryAfterMs: null, usage: null, durationMs: 1 };
      },
    };
    const providers = new ProviderRegistry();
    providers.register(fake);
    const lease = {
      executionId: "e1",
      leaseToken: "t",
      leaseExpiresAt: Date.now() + 60_000,
      task: { id: "task1", key: "feat", type: "implement", title: "Feature", description: "", role: null, attempt: 2, branch: "studio/task/feat", baseBranch: null, input: { worktreeKey: "feat" } },
      project: { id: "ws", name: "P", repoPath: l.repoPath, repoOrigin: "new", sourcePath: null, repositoryUrl: null, gitRemote: null, integrationBranch: "studio/integration", adapter: null, commands: {}, autonomy: {} as never },
      protectedPaths: [],
      agent: { provider: "fake", model: null, mode: "code", systemPrompt: "s", prompt: "do it", outputSchema: null, timeoutMs: 60_000, allowNetwork: false, resumeSessionId: null, mcpServers: [] },
    } as unknown as LeasedTask;
    const deps = { providers, adapters: await createAdapterRegistry(), workspacesDir: dir, artifactsDir: join(dir, "art"), workerCapabilities: [], log: () => {}, signal: new AbortController().signal };

    const r1 = await executeTask(lease, deps);
    expect(r1.status).toBe("failed");
    expect(r1.failureClass).toBe("implementation_bug");
    expect(r1.error).toMatch(/conflict markers remain in: README\.md/);
    expect(prompts[0]).toMatch(/left conflict markers in: README\.md/);
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head); // nothing with markers committed

    const r2 = await executeTask({ ...lease, executionId: "e2" }, deps);
    expect(r2.status).toBe("failed");
    expect(prompts[1]).toMatch(/left conflict markers in: README\.md/); // told again
    expect(g(wt.path, "rev-parse", "HEAD")).toBe(head);
  });
});
