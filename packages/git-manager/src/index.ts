import { existsSync, mkdirSync, readdirSync, writeFileSync, cpSync, statSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { runCommand } from "@aicrew/security";

export const INTEGRATION_BRANCH = "studio/integration";
export const taskBranch = (key: string) => `studio/task/${key}`;

const IDENTITY = ["-c", "user.name=AICrew Studio", "-c", "user.email=studio@aicrew.local", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"];

export interface GitResult {
  code: number | null;
  out: string;
}

// ---------------------------------------------------------------------------
// Worktree integrity. Agents can write anything inside their worktree,
// including the `.git` gitlink file. Studio git commands run outside the
// sandbox, so a gitlink pointing at an agent-controlled directory (whose
// config could set e.g. core.fsmonitor to a command) would be a sandbox
// escape. The expected gitdir of every task worktree is therefore derived
// from the trusted main repository, and git always runs with explicit
// --git-dir/--work-tree for registered worktrees.
// ---------------------------------------------------------------------------

const trustedGitdirs = new Map<string, string>();
/** Canonical path (resolves /var → /private/var style symlinks) when it exists. */
const canon = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Finds the gitdir that the main repository itself registered for `worktree`. */
function trustedGitdirFor(repoPath: string, worktree: string): string | null {
  const dir = join(repoPath, ".git", "worktrees");
  if (!existsSync(dir)) return null;
  const want = join(canon(worktree), ".git");
  for (const name of readdirSync(dir)) {
    try {
      const back = readFileSync(join(dir, name, "gitdir"), "utf8").trim();
      if (resolve(back) === want || canon(back) === want) return canon(join(dir, name));
    } catch {
      /* not a worktree entry */
    }
  }
  return null;
}

export function registerWorktree(repoPath: string, worktree: string): string {
  const gitdir = trustedGitdirFor(repoPath, worktree);
  if (!gitdir) throw new Error(`worktree ${worktree} is not registered in ${repoPath}`);
  trustedGitdirs.set(canon(worktree), gitdir);
  return gitdir;
}

/** Throws when a registered worktree's gitlink was replaced or redirected. */
export function assertWorktreeIntegrity(worktree: string): string | null {
  const expected = trustedGitdirs.get(canon(worktree));
  const link = join(worktree, ".git");
  const st = existsSync(link) ? lstatSync(link) : null;
  if (!expected) {
    // Fail closed: a linked worktree (gitlink file) must have been registered
    // from the trusted main repository before the studio runs git in it.
    if (st && !st.isDirectory()) throw new Error(`refusing to run git in unregistered worktree ${worktree}`);
    return null;
  }
  const target = st?.isFile() ? /^gitdir:\s*(.+)$/m.exec(readFileSync(link, "utf8"))?.[1]?.trim() : undefined;
  if (!target || canon(resolve(worktree, target)) !== expected) {
    throw new Error(`refusing to run git: the .git link of ${worktree} was modified (possible sandbox escape attempt)`);
  }
  return expected;
}

export async function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<GitResult> {
  const gitdir = assertWorktreeIntegrity(cwd);
  const r = await runCommand({
    file: "git",
    args: [...IDENTITY, ...(gitdir ? ["--git-dir", gitdir, "--work-tree", resolve(cwd)] : []), ...args],
    cwd,
    trustedEnv: true,
    env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    timeoutMs,
  });
  return { code: r.exitCode, out: r.output.trim() };
}

async function gitOk(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const r = await git(cwd, args, timeoutMs);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.out.slice(-2000)}`);
  return r.out;
}

// ---------------------------------------------------------------------------
// Per-repository mutex (worktree creation, merges and commits mutate shared refs)
// ---------------------------------------------------------------------------

const locks = new Map<string, Promise<void>>();
export async function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(repo) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => next);
  locks.set(repo, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(repo) === chained) locks.delete(repo);
  }
}

// ---------------------------------------------------------------------------
// Repository setup
// ---------------------------------------------------------------------------

export interface RepoLayout {
  projectDir: string;
  repoPath: string;
  integrationPath: string;
}

const DEFAULT_GITIGNORE = [
  "node_modules/",
  "dist/",
  "build/",
  ".env",
  ".env.*",
  "!.env.example",
  "coverage/",
  "test-results/",
  "playwright-report/",
  ".DS_Store",
  "*.log",
  "Library/",
  "Temp/",
  "Obj/",
  "Logs/",
  "UserSettings/",
  "__pycache__/",
  ".venv/",
  "bin/",
  "obj/",
  ".studio/tmp/",
  "",
].join("\n");

export async function isGitRepo(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  const r = await git(path, ["rev-parse", "--is-inside-work-tree"]);
  return r.code === 0 && r.out === "true";
}

export async function isDirty(path: string): Promise<boolean> {
  const r = await git(path, ["status", "--porcelain"]);
  return r.code === 0 && r.out.length > 0;
}

export async function headSha(path: string, ref = "HEAD"): Promise<string | null> {
  const r = await git(path, ["rev-parse", ref]);
  return r.code === 0 ? r.out : null;
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const r = await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  return r.code === 0;
}

/**
 * Prepares the project repository on this worker:
 *  - new:      creates a fresh repo with an initial commit on `main`
 *  - imported: uses the user's local git repo in place (never touches its
 *              working tree; all studio work happens on studio/* branches
 *              in separate worktrees). Non-git directories are copied.
 *  - cloned:   clones the remote repository.
 * Always ensures the integration worktree exists. Idempotent.
 */
export async function prepareRepository(opts: {
  projectDir: string;
  origin: "new" | "imported" | "cloned";
  sourcePath?: string | null;
  repositoryUrl?: string | null;
  projectName: string;
}): Promise<RepoLayout & { notes: string[] }> {
  const notes: string[] = [];
  mkdirSync(opts.projectDir, { recursive: true });
  let repoPath = join(opts.projectDir, "repo");

  if (opts.origin === "imported" && opts.sourcePath) {
    if (await isGitRepo(opts.sourcePath)) {
      repoPath = opts.sourcePath;
      if (await isDirty(repoPath)) {
        notes.push("Source repository has uncommitted changes; they are left untouched (studio works on studio/* branches in separate worktrees).");
      }
    } else if (!existsSync(join(repoPath, ".git"))) {
      notes.push("Source directory is not a git repository; it was copied into the studio workspace and initialised as a new repository (original left untouched).");
      cpSync(opts.sourcePath, repoPath, {
        recursive: true,
        filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src),
      });
      await initRepo(repoPath, opts.projectName, false);
    }
  } else if (opts.origin === "cloned" && opts.repositoryUrl) {
    if (!existsSync(join(repoPath, ".git"))) {
      await gitOk(opts.projectDir, ["clone", "--no-recurse-submodules", opts.repositoryUrl, "repo"], 30 * 60_000);
      notes.push(`Cloned ${opts.repositoryUrl}`);
    }
  } else {
    // New project: in its own folder under the projects root when one was assigned, else inside the workspace.
    if (opts.sourcePath) repoPath = opts.sourcePath;
    if (!existsSync(join(repoPath, ".git"))) {
      if (existsSync(repoPath) && readdirSync(repoPath).some((n) => ![".DS_Store", "Thumbs.db", "desktop.ini"].includes(n))) {
        throw new Error(`project folder ${repoPath} is not empty and not a git repository; refusing to initialise over existing files`);
      }
      mkdirSync(repoPath, { recursive: true });
      await initRepo(repoPath, opts.projectName, true);
      notes.push(`Created new repository in ${repoPath}`);
    }
  }

  const integrationPath = join(opts.projectDir, "integration");
  await withRepoLock(repoPath, async () => {
    // Make sure HEAD has at least one commit (empty imported repos).
    if (!(await headSha(repoPath))) {
      await gitOk(repoPath, ["commit", "--allow-empty", "-m", "chore: initial commit"]);
    }
    if (!(await branchExists(repoPath, INTEGRATION_BRANCH))) {
      await gitOk(repoPath, ["branch", INTEGRATION_BRANCH, "HEAD"]);
    }
    if (!existsSync(join(integrationPath, ".git"))) {
      await git(repoPath, ["worktree", "prune"]);
      await gitOk(repoPath, ["worktree", "add", integrationPath, INTEGRATION_BRANCH]);
    }
    // Agents and project commands write inside the integration worktree too.
    registerWorktree(repoPath, integrationPath);
  });
  return { projectDir: opts.projectDir, repoPath, integrationPath, notes };
}

async function initRepo(repoPath: string, name: string, withReadme: boolean): Promise<void> {
  await gitOk(repoPath, ["init", "-q", "-b", "main"]);
  if (!existsSync(join(repoPath, ".gitignore"))) writeFileSync(join(repoPath, ".gitignore"), DEFAULT_GITIGNORE);
  if (withReadme && !existsSync(join(repoPath, "README.md"))) writeFileSync(join(repoPath, "README.md"), `# ${name}\n\nCreated by AICrew Studio.\n`);
  await gitOk(repoPath, ["add", "-A"]);
  await gitOk(repoPath, ["commit", "-q", "--allow-empty", "-m", "chore: initialise repository"]);
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

/** Creates (or reuses) an isolated worktree for a task on its own branch. Idempotent. */
export async function ensureTaskWorktree(layout: RepoLayout, key: string, baseBranch = INTEGRATION_BRANCH): Promise<{ path: string; branch: string; created: boolean }> {
  const branch = taskBranch(key);
  const path = join(layout.projectDir, `task-${key}`);
  return withRepoLock(layout.repoPath, async () => {
    if (existsSync(join(path, ".git")) && trustedGitdirFor(layout.repoPath, path)) {
      registerWorktree(layout.repoPath, path);
      assertWorktreeIntegrity(path);
      return { path, branch, created: false };
    }
    await git(layout.repoPath, ["worktree", "prune"]);
    if (await branchExists(layout.repoPath, branch)) {
      await gitOk(layout.repoPath, ["worktree", "add", path, branch]);
    } else {
      await gitOk(layout.repoPath, ["worktree", "add", "-b", branch, path, baseBranch]);
    }
    registerWorktree(layout.repoPath, path);
    return { path, branch, created: true };
  });
}

export async function removeWorktree(layout: RepoLayout, path: string): Promise<void> {
  await withRepoLock(layout.repoPath, async () => {
    const key = canon(path);
    await git(layout.repoPath, ["worktree", "remove", "--force", path]);
    trustedGitdirs.delete(key);
    await git(layout.repoPath, ["worktree", "prune"]);
  });
}

export function listWorktreeDirs(projectDir: string): string[] {
  if (!existsSync(projectDir)) return [];
  return readdirSync(projectDir).filter((d) => {
    try {
      return statSync(join(projectDir, d)).isDirectory() && existsSync(join(projectDir, d, ".git"));
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Commits, diffs, merges
// ---------------------------------------------------------------------------

/** Stages everything and commits. Returns the new sha, or null if nothing changed. */
export async function commitAll(worktree: string, message: string, repoForLock?: string): Promise<string | null> {
  const fn = async () => {
    await gitOk(worktree, ["add", "-A"]);
    const st = await git(worktree, ["diff", "--cached", "--quiet"]);
    if (st.code === 0) return null;
    await gitOk(worktree, ["commit", "-q", "--no-verify", "-m", message]);
    return headSha(worktree);
  };
  return repoForLock ? withRepoLock(repoForLock, fn) : fn();
}

export async function diffAgainst(worktree: string, base: string, maxChars = 120_000): Promise<{ diff: string; stat: string; files: string[] }> {
  const mb = (await git(worktree, ["merge-base", base, "HEAD"])).out || base;
  const stat = (await git(worktree, ["diff", "--stat", `${mb}...HEAD`])).out;
  const names = (await git(worktree, ["diff", "--name-only", `${mb}...HEAD`])).out.split("\n").filter(Boolean);
  let diff = (await git(worktree, ["diff", "--unified=3", `${mb}...HEAD`], 60_000)).out;
  if (diff.length > maxChars) diff = diff.slice(0, maxChars) + `\n[... diff truncated, ${diff.length - maxChars} more characters ...]`;
  return { diff, stat, files: names };
}

export async function isAncestor(repo: string, ref: string, of: string): Promise<boolean> {
  const r = await git(repo, ["merge-base", "--is-ancestor", ref, of]);
  return r.code === 0;
}

export interface MergeOutcome {
  /** stale: `requireUpToDate` was set and the integration branch has commits the task branch lacks. */
  status: "merged" | "already-merged" | "conflict" | "error" | "stale";
  sha: string | null;
  conflicts: string[];
  message: string;
}

/**
 * Merges a task branch into the integration branch (in the integration
 * worktree). Idempotent: an already merged branch is reported, not re-merged.
 * On conflict the merge is aborted and the conflicting files are returned.
 */
export async function mergeIntoIntegration(layout: RepoLayout, branch: string, message: string, opts: { requireUpToDate?: boolean } = {}): Promise<MergeOutcome> {
  return withRepoLock(layout.repoPath, async () => {
    const wt = layout.integrationPath;
    if (await isAncestor(wt, branch, "HEAD")) {
      return { status: "already-merged", sha: await headSha(wt), conflicts: [], message: `${branch} already integrated` };
    }
    // Merge queue: only a branch that already contains the integration head (so the merge result is
    // exactly the tree that was validated on the task branch) may be merged. Checked under the lock.
    if (opts.requireUpToDate && !(await isAncestor(wt, "HEAD", branch))) {
      return { status: "stale", sha: null, conflicts: [], message: `the integration branch moved; ${branch} no longer contains its head` };
    }
    // Never merge on top of a dirty integration tree.
    if (await isDirty(wt)) await gitOk(wt, ["reset", "--hard", "HEAD"]);
    const r = await git(wt, ["merge", "--no-ff", "--no-edit", "-m", message, branch]);
    if (r.code === 0) return { status: "merged", sha: await headSha(wt), conflicts: [], message: r.out.slice(-500) };
    const conflicts = (await git(wt, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
    await git(wt, ["merge", "--abort"]);
    if (conflicts.length) return { status: "conflict", sha: null, conflicts, message: r.out.slice(-2000) };
    return { status: "error", sha: null, conflicts: [], message: r.out.slice(-2000) };
  });
}

/**
 * Brings the integration branch into a task branch so an agent can resolve
 * conflicts in the task worktree. Leaves conflict markers in place.
 */
export async function mergeIntegrationIntoTask(taskWorktree: string, repoForLock: string): Promise<{ conflicts: string[]; clean: boolean }> {
  return withRepoLock(repoForLock, async () => {
    if (await isDirty(taskWorktree)) await commitAll(taskWorktree, "chore: save work before integration merge");
    const r = await git(taskWorktree, ["merge", "--no-ff", "--no-edit", INTEGRATION_BRANCH]);
    if (r.code === 0) return { conflicts: [], clean: true };
    const conflicts = (await git(taskWorktree, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
    return { conflicts, clean: false };
  });
}

/**
 * Merge queue step: brings the integration branch into a reviewed task branch so the combined state
 * can be validated before it reaches the integration branch. Uncommitted leftovers in the worktree are
 * not part of the reviewed work: they are saved to refs/studio/abandoned/<key>-<time> and removed.
 * On conflict the merge is aborted and the branch is left unchanged.
 */
export async function mergeIntegrationForValidation(taskWorktree: string, repoForLock: string): Promise<{ clean: boolean; conflicts: string[]; abandonedRef?: string; message: string }> {
  return withRepoLock(repoForLock, async () => {
    const abandonedRef = await setAsideLeftovers(taskWorktree);
    const r = await git(taskWorktree, ["merge", "--no-ff", "--no-edit", INTEGRATION_BRANCH]);
    if (r.code === 0) return { clean: true, conflicts: [], abandonedRef, message: r.out.slice(-500) };
    const conflicts = await unmergedFiles(taskWorktree);
    await git(taskWorktree, ["merge", "--abort"]);
    return { clean: false, conflicts, abandonedRef, message: r.out.slice(-2000) };
  });
}

/**
 * Makes a task worktree exactly its committed head: an unfinished merge is aborted, uncommitted
 * leftovers (not part of the reviewed work) are saved to refs/studio/abandoned/<key>-<time> and
 * removed. Ignored files (caches, node_modules) stay. Returns the backup ref, if any.
 */
export async function cleanTaskWorktree(taskWorktree: string, repoForLock: string): Promise<string | undefined> {
  return withRepoLock(repoForLock, () => setAsideLeftovers(taskWorktree));
}

async function setAsideLeftovers(taskWorktree: string): Promise<string | undefined> {
  if (await mergeInProgress(taskWorktree)) await git(taskWorktree, ["merge", "--abort"]);
  if (!(await isDirty(taskWorktree))) return undefined;
  await gitOk(taskWorktree, ["add", "-A"]);
  const tree = await gitOk(taskWorktree, ["write-tree"]);
  const sha = await gitOk(taskWorktree, ["commit-tree", tree, "-p", "HEAD", "-m", "studio: uncommitted leftovers found before integration"]);
  const branch = (await git(taskWorktree, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const key = branch.replace(/^studio\/task\//, "").replace(/[^A-Za-z0-9._-]/g, "-") || "task";
  const abandonedRef = `refs/studio/abandoned/${key}-${Date.now()}`;
  await gitOk(taskWorktree, ["update-ref", abandonedRef, sha]);
  await gitOk(taskWorktree, ["reset", "-q", "--hard", "HEAD"]);
  await gitOk(taskWorktree, ["clean", "-q", "-fd"]);
  return abandonedRef;
}

/** Untracked, not ignored files of a worktree (paths relative to it). */
export async function untrackedFiles(worktree: string): Promise<string[]> {
  return (await git(worktree, ["ls-files", "-z", "--others", "--exclude-standard"])).out.split("\0").filter(Boolean);
}

/** Tracked files of a worktree (paths relative to it). */
export async function trackedFiles(worktree: string): Promise<string[]> {
  return (await git(worktree, ["ls-files", "-z"])).out.split("\0").filter(Boolean);
}

/** Tracked files whose worktree or staged content differs from HEAD (incl. deleted ones). */
export async function modifiedTrackedFiles(worktree: string): Promise<string[]> {
  return (await git(worktree, ["diff", "--name-only", "-z", "HEAD"])).out.split("\0").filter(Boolean);
}

/** Restores the given tracked files to their HEAD content (worktree and index). */
export async function restoreTrackedFiles(worktree: string, files: string[]): Promise<void> {
  for (let i = 0; i < files.length; i += 100) await gitOk(worktree, ["checkout", "-q", "HEAD", "--", ...files.slice(i, i + 100)]);
}

async function mergeInProgress(worktree: string): Promise<boolean> {
  return (await git(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
}

async function unmergedFiles(worktree: string): Promise<string[]> {
  return (await git(worktree, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
}

/** Files changed by the task: committed since the merge-base with `base`, uncommitted, and new untracked files. */
export async function changedSinceBase(worktree: string, base = INTEGRATION_BRANCH): Promise<string[]> {
  const mb = (await git(worktree, ["merge-base", base, "HEAD"])).out || base;
  const tracked = (await git(worktree, ["diff", "--name-only", mb])).out.split("\n");
  const untracked = (await git(worktree, ["ls-files", "--others", "--exclude-standard"])).out.split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

/**
 * Files changed by the task that still contain a real conflict block: a line starting with
 * "<<<<<<< ", a line that is exactly "=======" and a line starting with ">>>>>>> ", all three.
 */
export async function conflictMarkerFiles(worktree: string, base = INTEGRATION_BRANCH): Promise<string[]> {
  const out: string[] = [];
  for (const f of await changedSinceBase(worktree, base)) {
    try {
      const p = join(worktree, f);
      const st = lstatSync(p);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
      const text = readFileSync(p, "utf8");
      if (text.includes("\0")) continue;
      if (/^<<<<<<< /m.test(text) && /^=======\r?$/m.test(text) && /^>>>>>>> /m.test(text)) out.push(f);
    } catch {
      /* deleted or unreadable: no markers */
    }
  }
  return out;
}

export interface BaseSync {
  action: "up-to-date" | "fast-forwarded" | "merged" | "conflict";
  conflicts: string[];
  ownCommits: number;
  /** Uncommitted leftovers of an earlier attempt, saved before the branch was reset to the base. */
  abandonedRef?: string;
}

/**
 * Brings a reused task branch up to date with its base (normally the integration branch) before an
 * agent works on it, so a branch created before earlier work was integrated (e.g. the scaffold) does
 * not run against a stale tree.
 * - A merge still in progress (e.g. an interrupted attempt) is kept: its conflicts are reported again
 *   and unmerged state is never committed automatically.
 * - A branch without commits of its own is reset to the base; uncommitted leftovers are first saved
 *   to refs/studio/abandoned/<key>-<time>.
 * - A branch with its own commits keeps them (leftovers committed) and gets the base merged in;
 *   conflicts are left for the agent to resolve.
 */
export async function syncTaskBranchWithBase(taskWorktree: string, repoForLock: string, base = INTEGRATION_BRANCH): Promise<BaseSync> {
  return withRepoLock(repoForLock, async () => {
    const countOwn = async () => Number((await git(taskWorktree, ["rev-list", "--count", `${base}..HEAD`])).out || "0");
    if (await mergeInProgress(taskWorktree)) {
      // Files that still contain conflict blocks (unmerged index entries resolved in the tree count as resolved).
      const conflicts = await conflictMarkerFiles(taskWorktree, base);
      if (conflicts.length) return { action: "conflict", conflicts, ownCommits: await countOwn() };
      // Resolved but never committed (interrupted after the resolution): finish the merge.
      await commitAll(taskWorktree, "chore: merge the base branch");
    }
    if (await isAncestor(taskWorktree, base, "HEAD")) return { action: "up-to-date", conflicts: [], ownCommits: 0 };
    const ownCommits = await countOwn();
    if (ownCommits === 0) {
      let abandonedRef: string | undefined;
      if (await isDirty(taskWorktree)) {
        await gitOk(taskWorktree, ["add", "-A"]);
        const tree = await gitOk(taskWorktree, ["write-tree"]);
        const sha = await gitOk(taskWorktree, ["commit-tree", tree, "-p", "HEAD", "-m", "studio: uncommitted leftovers of an interrupted attempt"]);
        const branch = (await git(taskWorktree, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
        const key = branch.replace(/^studio\/task\//, "").replace(/[^A-Za-z0-9._-]/g, "-") || "task";
        abandonedRef = `refs/studio/abandoned/${key}-${Date.now()}`;
        await gitOk(taskWorktree, ["update-ref", abandonedRef, sha]);
      }
      await gitOk(taskWorktree, ["reset", "-q", "--hard", base]);
      // Without -x: ignored build caches (e.g. Unity Library/, node_modules) stay.
      if (abandonedRef) await gitOk(taskWorktree, ["clean", "-q", "-fd"]);
      return { action: "fast-forwarded", conflicts: [], ownCommits, abandonedRef };
    }
    if (await isDirty(taskWorktree)) await commitAll(taskWorktree, "chore: save work before updating from the base branch");
    const r = await git(taskWorktree, ["merge", "--no-ff", "--no-edit", base]);
    if (r.code === 0) return { action: "merged", conflicts: [], ownCommits };
    return { action: "conflict", conflicts: await unmergedFiles(taskWorktree), ownCommits };
  });
}

export async function hasConflictMarkers(worktree: string): Promise<string[]> {
  const r = await git(worktree, ["grep", "-l", "-E", "^(<<<<<<<|>>>>>>>) "]);
  return r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
}

/** Rolls the integration branch back to a previous commit by reverting (history preserving). */
export async function rollbackIntegration(layout: RepoLayout, toSha: string): Promise<string | null> {
  return withRepoLock(layout.repoPath, async () => {
    const wt = layout.integrationPath;
    await gitOk(wt, ["revert", "--no-edit", "--no-commit", `${toSha}..HEAD`]);
    await gitOk(wt, ["commit", "-q", "--no-verify", "-m", `revert: roll back integration to ${toSha.slice(0, 10)}`]);
    return headSha(wt);
  });
}

/** For repositories created by the studio: fast-forward main to the integration branch on delivery. */
export async function fastForwardMain(layout: RepoLayout): Promise<boolean> {
  return withRepoLock(layout.repoPath, async () => {
    const current = (await git(layout.repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).out;
    if (current !== "main" || (await isDirty(layout.repoPath))) return false;
    const r = await git(layout.repoPath, ["merge", "--ff-only", INTEGRATION_BRANCH]);
    return r.code === 0;
  });
}

export async function log(worktree: string, n = 30): Promise<Array<{ sha: string; subject: string; date: string }>> {
  const r = await git(worktree, ["log", `-n${n}`, "--pretty=format:%H%x09%cI%x09%s"]);
  if (r.code !== 0) return [];
  return r.out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, date, ...rest] = l.split("\t");
      return { sha, date, subject: rest.join("\t") };
    });
}

export async function lsFiles(worktree: string): Promise<string[]> {
  const r = await git(worktree, ["ls-files"], 60_000);
  return r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
}

// ---------------------------------------------------------------------------
// Remote synchronisation (distributed mode)
// ---------------------------------------------------------------------------

export async function pushBranch(worktree: string, remote: string, branch: string): Promise<GitResult> {
  return git(worktree, ["push", remote, `${branch}:${branch}`], 10 * 60_000);
}

export async function fetchBranch(repo: string, remote: string, branch: string): Promise<GitResult> {
  return git(repo, ["fetch", remote, `${branch}:${branch}`], 10 * 60_000);
}
