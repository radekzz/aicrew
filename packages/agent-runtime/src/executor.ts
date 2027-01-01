import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  isInsidePathReal,
  isStudioVerifiedAdapter,
  pathsOverlap,
  isValidModelId,
  truncateMiddle,
  type ArtifactRef,
  type CommandOutcome,
  type ExecutionCompletion,
  type GateResult,
  type LeasedTask,
  type McpServer,
} from "@aicrew/shared";
import type { ProviderRegistry } from "@aicrew/provider-sdk";
import type { AdapterContext, AdapterRegistry, CommandResult, ProjectCapabilities } from "@aicrew/project-sdk";
import { addProtectedRoots, untrusted, workspaceKeepPaths, type SandboxPolicy } from "@aicrew/security";
import {
  commitAll,
  diffAgainst,
  ensureTaskWorktree,
  fastForwardMain,
  fetchBranch,
  conflictMarkerFiles,
  cleanTaskWorktree,
  git,
  headSha,
  INTEGRATION_BRANCH,
  isAncestor,
  mergeIntegrationForValidation,
  mergeIntegrationIntoTask,
  syncTaskBranchWithBase,
  mergeIntoIntegration,
  prepareRepository,
  pushBranch,
  removeWorktree,
  type RepoLayout,
  registerWorktree,
  modifiedTrackedFiles,
  restoreTrackedFiles,
  trackedFiles,
  untrackedFiles,
} from "@aicrew/git-manager";
import { RUNTIME_CONTEXT_MARKER } from "@aicrew/orchestrator";
import { buildRuntimeContext, ensureStudioExclude, type FetchInputImage } from "./context.ts";
import { browserAvailable, runVisualChecks } from "./visual.ts";

export interface ExecutorDeps {
  providers: ProviderRegistry;
  adapters: AdapterRegistry;
  workspacesDir: string;
  /** MCP registry of this worker (read per task, so connect/disconnect applies without restart). */
  mcpServers?: () => McpServer[];
  /** This worker's studio folders (installation, home, workspaces, data, artifacts): a project folder never overlaps them. */
  reservedDirs?: string[];
  /** This worker's projects root (hidden from agents together with the lease's protectedPaths). */
  projectsDir?: string;
  artifactsDir: string;
  workerCapabilities: string[];
  log: (stream: "stdout" | "stderr" | "system" | "tool", text: string) => void;
  /** Uploads a small artifact to the control plane; returns the stored path or null. */
  upload?: (a: ArtifactRef) => Promise<string | null>;
  /** Downloads an image of a user input named by the lease. */
  fetchInputImage?: FetchInputImage;
  signal: AbortSignal;
}

type Completion = Omit<ExecutionCompletion, "leaseToken">;

const base = (): Completion => ({
  status: "succeeded",
  failureClass: null,
  error: null,
  output: null,
  summary: null,
  sessionId: null,
  commit: null,
  diffStat: null,
  commands: [],
  gates: [],
  artifacts: [],
  usage: null,
  provider: null,
  retryAfterMs: null,
});

const fail = (failureClass: ExecutionCompletion["failureClass"], error: string, extra: Partial<Completion> = {}): Completion => ({
  ...base(),
  status: "failed",
  failureClass,
  error,
  ...extra,
});

/** Executes one leased task on this worker. Never throws: every outcome becomes a completion. */
export async function executeTask(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  // Other projects and the projects root are never readable by this task's agents or commands;
  // the task's own worktree and git directory stay readable through keep/readable paths.
  // workspacesDir too: other projects' worktrees live there even when it is outside the studio home.
  addProtectedRoots([deps.projectsDir, deps.workspacesDir, ...(lease.protectedPaths ?? [])]);
  try {
    const completion = await (async (): Promise<Completion> => {
      switch (lease.task.type) {
        case "bootstrap":
          return await bootstrap(lease, deps);
        case "integrate":
          return await integrate(lease, deps);
        case "quality":
          return await quality(lease, deps);
        case "deliver":
          return await deliver(lease, deps);
        default:
          return await agentTask(lease, deps);
      }
    })();
    // A failure produced by the abort itself (a Unity run killed or cancelled while waiting for the
    // one-at-a-time lock, e.g. on a worker stop) is a cancellation: re-queued without charging an attempt.
    if (deps.signal.aborted && completion.status === "failed") return { ...base(), status: "cancelled", failureClass: "cancelled", error: "cancelled" };
    return completion;
  } catch (e) {
    if (deps.signal.aborted) return { ...base(), status: "cancelled", failureClass: "cancelled", error: "cancelled" };
    const msg = (e as Error).stack ?? String(e);
    const env = /ENOSPC|EACCES|ENOENT.*(git|node)|not a git repository/i.test(msg);
    return fail(env ? "environment_failure" : "infrastructure_failure", truncateMiddle(msg, 8000));
  }
}

// ---------------------------------------------------------------------------
// Workspace layout
// ---------------------------------------------------------------------------

async function layoutFor(lease: LeasedTask, deps: ExecutorDeps): Promise<RepoLayout> {
  const projectDir = join(deps.workspacesDir, lease.project.id);
  const integrationPath = join(projectDir, "integration");
  const repoPath = lease.project.repoPath && existsSync(lease.project.repoPath) ? lease.project.repoPath : join(projectDir, "repo");
  if (existsSync(join(integrationPath, ".git")) && existsSync(repoPath)) {
    registerWorktree(repoPath, integrationPath); // trusted gitdir (see git-manager worktree integrity)
    return { projectDir, repoPath, integrationPath };
  }
  // Distributed mode: a worker without a local copy clones the shared remote.
  if (lease.project.gitRemote) {
    const l = await prepareRepository({ projectDir, origin: "cloned", repositoryUrl: lease.project.gitRemote, projectName: lease.project.name });
    await fetchBranch(l.repoPath, "origin", INTEGRATION_BRANCH);
    return l;
  }
  throw new Error(`Project workspace not found on this worker (${projectDir}); not a git repository here`);
}

/** Read access for a worktree's git directories (they live in the project folder, which may be protected). */
function gitReadable(workspace: string): string[] {
  return workspaceKeepPaths(workspace).slice(1);
}

function sandboxFor(paths: string[], lease: LeasedTask): SandboxPolicy {
  return { writablePaths: paths, readablePaths: paths.flatMap(gitReadable), allowNetwork: lease.project.autonomy.allowNetworkForAgents };
}

function adapterCtx(lease: LeasedTask, deps: ExecutorDeps, workspace: string, commands: CommandOutcome[], artifactsSub: string): AdapterContext {
  const artifactsDir = join(deps.artifactsDir, lease.project.id, artifactsSub);
  mkdirSync(artifactsDir, { recursive: true });
  const c = lease.project.commands as Record<string, string | null | undefined>;
  return {
    workspace,
    sandbox: { writablePaths: [workspace, artifactsDir], readablePaths: gitReadable(workspace), allowNetwork: true },
    overrides: {
      install: c.install ?? undefined,
      build: c.build ?? undefined,
      test: c.test ?? undefined,
      lint: c.lint ?? undefined,
      e2e: c.e2e ?? undefined,
      preview: c.preview ?? undefined,
      previewUrl: c.previewUrl ?? undefined,
    },
    artifactsDir,
    workerCapabilities: deps.workerCapabilities,
    allowInstallScripts: lease.project.autonomy.allowInstallScripts,
    signal: deps.signal,
    onOutput: (s, t) => deps.log(s, t),
    audit: (a) => commands.push({ command: a.command, cwd: a.cwd, exitCode: a.exitCode, durationMs: a.durationMs, output: a.blocked ? `blocked: ${a.blocked}` : "", timedOut: false, sandboxed: a.sandboxed }),
  };
}

// ---------------------------------------------------------------------------
// System tasks
// ---------------------------------------------------------------------------

async function bootstrap(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  // Distributed mode: the control plane checked the folder against its own studio folders; this worker
  // checks it against its own (installation folder, home, workspaces), which may differ.
  // (The legacy layout keeps the repository in this worker's own workspace folder for the project: allowed.)
  const ownWorkspace = join(deps.workspacesDir, lease.project.id);
  for (const path of [lease.project.sourcePath, lease.project.repoPath]) {
    if (!path || !isAbsolute(path) || isInsidePathReal(path, ownWorkspace)) continue;
    const r = (deps.reservedDirs ?? []).find((d) => pathsOverlap(path, d));
    if (r) return fail("environment_failure", `Refusing to use project folder ${path} on worker: it is inside or contains the studio folder ${r}. Projects must live outside the AICrew Studio folder and its data; move the project or change the projects folder.`);
  }
  const projectDir = join(deps.workspacesDir, lease.project.id);
  deps.log("system", `preparing workspace in ${projectDir}`);
  const l = await prepareRepository({
    projectDir,
    origin: lease.project.repoOrigin,
    sourcePath: lease.project.sourcePath,
    repositoryUrl: lease.project.repositoryUrl,
    projectName: lease.project.name,
  });
  await ensureStudioExclude(l.repoPath);
  for (const n of l.notes) deps.log("system", n);
  const adapter = await deps.adapters.resolve(l.integrationPath, lease.project.adapter);
  const commands: CommandOutcome[] = [];
  const caps = await adapter.discoverCapabilities(l.integrationPath, adapterCtx(lease, deps, l.integrationPath, commands, "bootstrap"));
  deps.log("system", `adapter ${adapter.id}; languages ${caps.languages.join(", ") || "-"}`);
  return {
    ...base(),
    summary: `repository ready (${lease.project.repoOrigin}); adapter ${adapter.id}`,
    output: { repoPath: l.repoPath, integrationPath: l.integrationPath, projectDir, adapter: adapter.id, capabilities: caps, notes: l.notes },
    commit: await headSha(l.integrationPath),
  };
}

/**
 * Integration works like a merge queue: the integration branch only ever receives a state the studio
 * validated. A task branch that already contains the integration head and whose head is the commit
 * the studio validated last (input.validatedCommit) is merged as it is. Otherwise the integration
 * branch is merged into the task branch first and the combined state is validated in the task
 * worktree; a failing combination is not merged (output.status "validation_failed").
 */
async function integrate(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  const l = await layoutFor(lease, deps);
  const t = lease.task;
  const branch = t.branch!;
  const key = String(t.input.worktreeKey ?? t.key);
  const validatedCommit = typeof t.input.validatedCommit === "string" ? t.input.validatedCommit : null;
  if (lease.project.gitRemote) await fetchBranch(l.repoPath, "origin", branch);
  const commands: CommandOutcome[] = [];
  let gates: GateResult[] = [];
  let warnings: string | null = null;
  for (let round = 1; ; round++) {
    const alreadyMerged = await isAncestor(l.repoPath, branch, INTEGRATION_BRANCH);
    const upToDate = await isAncestor(l.repoPath, INTEGRATION_BRANCH, branch);
    const head = await headSha(l.repoPath, branch);
    if (!alreadyMerged && !(upToDate && validatedCommit && head === validatedCommit)) {
      const wt = await ensureTaskWorktree(l, key, t.baseBranch ?? INTEGRATION_BRANCH);
      if (!upToDate) {
        const m = await mergeIntegrationForValidation(wt.path, l.repoPath);
        if (m.abandonedRef) deps.log("system", `uncommitted leftovers in ${wt.path} are not part of the reviewed work: saved to ${m.abandonedRef}`);
        if (!m.clean) {
          deps.log("system", `conflict merging ${INTEGRATION_BRANCH} into ${branch}: ${m.conflicts.join(", ")}`);
          return { ...base(), summary: `conflict ${branch}`, output: { status: "conflict", sha: null, conflicts: m.conflicts, message: m.message }, commit: null, commands };
        }
        deps.log("system", `merged ${INTEGRATION_BRANCH} into ${branch}; validating the combined state before integrating`);
      } else {
        deps.log("system", `${branch} contains the integration head but ${validatedCommit ? `its head is not the validated commit ${validatedCommit.slice(0, 10)}` : "no passed studio validation is recorded for its head"}; validating before integrating`);
        // Validate exactly the committed head: leftovers in the worktree are not part of the reviewed work.
        const saved = await cleanTaskWorktree(wt.path, l.repoPath);
        if (saved) deps.log("system", `uncommitted leftovers in ${wt.path} are not part of the reviewed work: saved to ${saved}`);
        const wtHead = await headSha(wt.path);
        if (wtHead !== head) return fail("infrastructure_failure", `task worktree ${wt.path} is at ${wtHead ?? "?"} but ${branch} is at ${head ?? "?"}; refusing to validate a different state`, { commands });
      }
      const v = await validateWorktree(lease, deps, wt.path, commands, docsOnlyFor(lease));
      gates = v.gates;
      warnings = v.warnings;
      const combined = await headSha(wt.path);
      if (lease.project.gitRemote) await pushBranch(wt.path, "origin", branch);
      if (v.failure) {
        deps.log("system", `studio validation of ${branch} combined with ${INTEGRATION_BRANCH} failed; not integrating`);
        return {
          ...base(),
          summary: `validation_failed ${branch}`,
          commit: combined,
          gates,
          commands,
          output: { status: "validation_failed", sha: null, conflicts: [], message: v.failure.summary, validationOutput: v.failure.output, environment: v.failure.environment, studioWarnings: v.warnings },
        };
      }
    }
    const r = await mergeIntoIntegration(l, branch, `merge(${key}): integrate ${branch}`, { requireUpToDate: true });
    deps.log("system", `${r.status}: ${r.message.slice(0, 500)}`);
    if (r.status === "stale") {
      // Another integration moved the head between validation and merge: validate the new combination.
      if (round < 3) continue;
      return fail("integration_conflict", `${INTEGRATION_BRANCH} kept moving while ${branch} was being validated; retry`, { commands, gates });
    }
    if (r.status === "merged" || r.status === "already-merged") {
      if (lease.project.gitRemote) await pushBranch(l.integrationPath, "origin", INTEGRATION_BRANCH);
      // Free disk: the task worktree (incl. node_modules) is no longer needed.
      const wt = join(l.projectDir, `task-${key}`);
      if (existsSync(wt)) await removeWorktree(l, wt).catch(() => {});
    }
    return { ...base(), summary: `${r.status} ${branch}`, output: { status: r.status, sha: r.sha, conflicts: r.conflicts, message: r.message, studioWarnings: warnings }, commit: r.sha, gates, commands };
  }
}

async function deliver(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  const l = await layoutFor(lease, deps);
  const commands: CommandOutcome[] = [];
  const adapter = await deps.adapters.resolve(l.integrationPath, lease.project.adapter);
  const ctx = adapterCtx(lease, deps, l.integrationPath, commands, "delivery");
  const artifacts = await adapter.collectArtifacts(ctx).catch(() => [] as ArtifactRef[]);
  // The user asked to approve changes to main first: leave main untouched until they do.
  const held = lease.project.repoOrigin === "new" && lease.task.input.holdMain === true;
  const ff = lease.project.repoOrigin === "new" && !held ? await fastForwardMain(l) : false;
  const head = await headSha(l.integrationPath);
  deps.log(
    "system",
    held ? "main left unchanged: delivery waits for the user's approval" : ff ? "main fast-forwarded to the integration branch" : "integration branch left for the user to merge (existing repository)",
  );
  return {
    ...base(),
    summary: `delivered ${head?.slice(0, 10)}${held ? " (main unchanged, awaiting approval)" : ""}`,
    output: { fastForwarded: ff, heldForApproval: held, head, repoPath: l.repoPath, integrationPath: l.integrationPath },
    artifacts,
    commands,
    commit: head,
  };
}

function toGate(gate: GateResult["gate"], r: CommandResult): GateResult {
  return { gate, status: r.status, summary: r.summary, command: r.outcome?.command, durationMs: r.outcome?.durationMs, output: r.outcome ? truncateMiddle(r.outcome.output, 30_000) : undefined };
}

async function quality(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  const l = await layoutFor(lease, deps);
  const ws = l.integrationPath;
  const cycle = Number(lease.task.input.cycle ?? 0);
  const commands: CommandOutcome[] = [];
  const adapter = await deps.adapters.resolve(ws, lease.project.adapter);
  const ctx = adapterCtx(lease, deps, ws, commands, `quality-${cycle}`);
  const caps: ProjectCapabilities = await adapter.discoverCapabilities(ws, ctx);
  deps.log("system", `quality cycle ${cycle} with adapter ${adapter.id} (gui ${caps.gui})`);
  const gates: GateResult[] = [];
  const artifacts: ArtifactRef[] = [];
  const blockers = caps.blockers;

  const install = await adapter.installDependencies(ctx);
  if (install.status === "failed" || install.status === "blocked") {
    gates.push({ ...toGate("build", install), summary: `dependency install ${install.status}: ${install.summary}` });
  } else {
    const typecheck = adapter.typecheck ? await adapter.typecheck(ctx) : { status: "not_applicable" as const, summary: "no typecheck step" };
    const build = await adapter.build(ctx);
    gates.push(typecheck.status === "not_applicable" ? { ...toGate("compilation", build), gate: "compilation" } : toGate("compilation", typecheck));
    gates.push(toGate("build", build));
    gates.push(toGate("lint", await adapter.lint(ctx)));
    const unit = await adapter.test(ctx);
    gates.push({ ...toGate("unit_tests", unit), details: { total: unit.total, passed: unit.passed, failed: unit.failed, skipped: unit.skipped } });
    gates.push({ gate: "integration_tests", status: "not_applicable", summary: "integration tests run as part of the project's test command" });
    if (adapter.e2e) {
      const e2e = await adapter.e2e(ctx);
      gates.push({ ...toGate("e2e_tests", e2e), details: { total: e2e.total, passed: e2e.passed, failed: e2e.failed } });
    }
  }
  if (blockers.length) deps.log("system", `blockers: ${blockers.join("; ")}`);

  // Visual + performance evidence for web GUIs
  let screenshots: string[] = [];
  let consoleReport = "";
  const hasBrowser = await browserAvailable();
  if (caps.gui === "web") {
    if (!hasBrowser) {
      gates.push({ gate: "visual", status: "blocked", summary: "no Playwright Chromium available on this worker (run `pnpm run setup`)" });
    } else if (install.status === "failed") {
      gates.push({ gate: "visual", status: "not_executed", summary: "dependencies failed to install; preview not started" });
    } else {
      const preview = await adapter.launchPreview(ctx);
      if (preview.status !== "passed" || !preview.url) {
        gates.push({ gate: "visual", status: preview.status === "not_applicable" ? "not_executed" : "failed", summary: `preview: ${preview.summary}`, output: truncateMiddle(preview.logs(), 10_000) });
      } else {
        try {
          const v = await runVisualChecks(preview.url, ctx.artifactsDir, (t) => deps.log("system", t));
          gates.push(...v.gates);
          consoleReport = v.consoleReport;
          for (const s of v.screenshots) {
            const stored = deps.upload ? await deps.upload(s).catch(() => null) : null;
            artifacts.push({ ...s, uploaded: Boolean(stored), meta: { ...(s.meta ?? {}), storedPath: stored } });
          }
          screenshots = v.screenshots.map((s) => s.workerPath);
        } finally {
          await preview.stop();
        }
      }
    }
  } else {
    gates.push({ gate: "visual", status: caps.gui === "none" ? "not_applicable" : "not_executed", summary: caps.gui === "none" ? "no graphical interface" : `automated visual capture for ${caps.gui} projects needs simulator/engine tooling; see adapter notes` });
  }

  // Dependency audit (security evidence)
  gates.push(await dependencyAudit(ws, caps, ctx, deps));
  // Documentation evidence
  gates.push(documentationGate(ws));

  for (const a of await adapter.collectArtifacts(ctx).catch(() => [] as ArtifactRef[])) artifacts.push(a);
  // Gates of an aborted run (killed, or cancelled while waiting for Unity) say nothing about the project.
  if (deps.signal.aborted) throw new Error("cancelled during quality run");
  const reportPath = join(ctx.artifactsDir, "gates.json");
  writeFileSync(reportPath, JSON.stringify({ cycle, adapter: adapter.id, capabilities: caps, gates }, null, 2));
  const report: ArtifactRef = { kind: "report", name: `quality-${cycle}.json`, workerPath: reportPath, uploaded: false, mimeType: "application/json" };
  const storedReport = deps.upload ? await deps.upload(report).catch(() => null) : null;
  artifacts.push({ ...report, uploaded: Boolean(storedReport), meta: { storedPath: storedReport } });
  const summary = gates.map((g) => `${g.gate}:${g.status}`).join(" ");
  return {
    ...base(),
    summary,
    gates,
    artifacts,
    commands,
    output: { gui: caps.gui, adapter: adapter.id, hasE2eTooling: hasBrowser || deps.workerCapabilities.includes("playwright"), screenshots, consoleReport, blockers, notes: caps.notes },
    commit: await headSha(ws),
  };
}

async function dependencyAudit(ws: string, caps: ProjectCapabilities, ctx: AdapterContext, deps: ExecutorDeps): Promise<GateResult> {
  const { runCommand } = await import("@aicrew/security");
  let cmd: string | null = null;
  if (existsSync(join(ws, "package-lock.json"))) cmd = "npm audit --json --omit=dev";
  else if (existsSync(join(ws, "pnpm-lock.yaml"))) cmd = "pnpm audit --json --prod";
  if (!cmd) return { gate: "security", status: "not_executed", summary: `no dependency audit tool for ${caps.adapter}` };
  const r = await runCommand({ command: cmd, cwd: ws, sandbox: ctx.sandbox, timeoutMs: 120_000, audit: ctx.audit });
  try {
    const j = JSON.parse(r.output.slice(r.output.indexOf("{"))) as { metadata?: { vulnerabilities?: Record<string, number> } };
    const v = j.metadata?.vulnerabilities ?? {};
    const critical = v.critical ?? 0;
    const high = v.high ?? 0;
    deps.log("system", `dependency audit: ${JSON.stringify(v)}`);
    return { gate: "security", status: critical > 0 ? "failed" : "passed", summary: `production dependencies: ${critical} critical, ${high} high, ${v.moderate ?? 0} moderate`, command: cmd, details: v };
  } catch {
    return { gate: "security", status: "blocked", summary: "dependency audit could not run (offline registry?)", command: cmd, output: truncateMiddle(r.output, 4000) };
  }
}

function documentationGate(ws: string): GateResult {
  const readme = ["README.md", "readme.md", "Readme.md"].map((f) => join(ws, f)).find((f) => existsSync(f));
  if (!readme) return { gate: "documentation", status: "failed", summary: "README.md is missing" };
  const text = readFileSync(readme, "utf8");
  const hasRun = /(install|setup|getting started|run|usage|npm |pnpm |dotnet |python|unity)/i.test(text);
  const ok = text.length >= 400 && hasRun;
  return { gate: "documentation", status: ok ? "passed" : "failed", summary: ok ? `README.md present (${text.length} chars) with setup/run instructions` : "README.md is too short or lacks setup/run instructions" };
}

// ---------------------------------------------------------------------------
// Agent tasks
// ---------------------------------------------------------------------------

/** Connected MCP servers named by the lease, as defined on this worker. Missing ones are skipped with a note. */
function resolveMcp(names: string[], supported: boolean, deps: ExecutorDeps): McpServer[] {
  if (!names.length) return [];
  if (!supported) {
    deps.log("system", `MCP servers [${names.join(", ")}] are not available with this provider; the agent runs without them`);
    return [];
  }
  let defs: McpServer[] = [];
  try {
    defs = deps.mcpServers?.() ?? [];
  } catch (e) {
    deps.log("system", `cannot read this worker's MCP registry (mcp.json): ${(e as Error).message}`);
  }
  const out = defs.filter((d) => d.enabled && names.includes(d.name));
  const missing = names.filter((n) => !out.some((d) => d.name === n));
  if (missing.length) deps.log("system", `MCP servers [${missing.join(", ")}] are not connected on this worker; skipped`);
  return out;
}

async function agentTask(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  const a = lease.agent;
  if (!a) return fail("infrastructure_failure", "agent task without agent configuration");
  const provider = deps.providers.get(a.provider);
  if (!provider) return fail("provider_failure", `provider ${a.provider} is not installed on this worker`, { provider: a.provider });
  const l = await layoutFor(lease, deps);
  const t = lease.task;
  const key = String(t.input.worktreeKey ?? t.key);

  let cwd = l.integrationPath;
  if (a.mode === "code" || t.type === "review") {
    const wt = await ensureTaskWorktree(l, key, t.baseBranch ?? INTEGRATION_BRANCH);
    cwd = wt.path;
    deps.log("system", `${wt.created ? "created" : "reusing"} worktree ${wt.path} on ${wt.branch}`);
  }

  // A reused branch of a task's own work must start from the current base, not from the state when
  // it was first created (e.g. before the scaffold was integrated). Review, integration and repairs
  // of a reviewed target (input.targetTaskId) keep their branch exactly as it is.
  let baseNote = "";
  if (a.mode === "code" && ["implement", "docs", "repair"].includes(t.type) && !t.input.targetTaskId) {
    const baseBranch = t.baseBranch ?? INTEGRATION_BRANCH;
    const s = await syncTaskBranchWithBase(cwd, l.repoPath, baseBranch);
    if (s.action !== "up-to-date") {
      deps.log(
        "system",
        s.action === "fast-forwarded"
          ? `task branch had no commits of its own and was behind ${baseBranch}: reset to it${s.abandonedRef ? `; uncommitted leftovers of an earlier attempt saved to ${s.abandonedRef}` : ""}`
          : s.action === "merged"
            ? `task branch was behind ${baseBranch}: merged it in (${s.ownCommits} commit(s) of its own kept)`
            : `merge of ${baseBranch} into the task branch has unresolved conflicts in ${s.conflicts.join(", ")}`,
      );
    }
    if (s.action === "conflict") {
      baseNote = `\n\nNOTE: the studio merged the current ${baseBranch} branch into your task branch before you started, and it left conflict markers in: ${s.conflicts.join(", ")}. Resolve them first (keep both sides' intended behaviour), then do your task. Do not run git merge/rebase/reset yourself.`;
    } else if (s.abandonedRef) {
      baseNote = `\n\nNOTE: uncommitted files left by an interrupted earlier attempt were saved to ${s.abandonedRef} and removed; your branch now starts from the current ${baseBranch}. Redo the work in this tree.`;
    }
  }

  // Conflict resolution: bring the integration branch in first; may be clean. A clean merge is not
  // success by itself: the combined state must pass the same studio validation as an agent's work
  // (an earlier attempt's resolution may have failed it). Only then no agent is needed.
  if (t.type === "conflict") {
    if (a.mode !== "code") return fail("infrastructure_failure", "conflict tasks need an agent in code mode; nothing was merged");
    const m = await mergeIntegrationIntoTask(cwd, l.repoPath);
    const failedCommit = typeof t.input.failedCommit === "string" ? t.input.failedCommit : null;
    if (m.clean && failedCommit && (await headSha(cwd)) === failedCommit) {
      // Exactly the state whose studio validation already failed (integration or an earlier attempt):
      // validating it again would only repeat the failure. The agent gets the recorded output.
      deps.log("system", `the merged state is ${failedCommit.slice(0, 10)}, whose studio validation already failed; running the agent to fix the combined result`);
      const recorded = (typeof t.input.combinationFailure === "string" && t.input.combinationFailure) || (typeof t.input.validationOutput === "string" && t.input.validationOutput);
      baseNote += `\n\nNOTE: the integration branch is merged into your task branch without conflicts, but the studio's validation of this exact combined state (${failedCommit.slice(0, 10)}) FAILED earlier (a regression from combining both sides; ${recorded ? "the validation output is in this prompt" : "its output is not available here: run the project's checks yourself, or inspect the failing code, to find the failure"}). Find the root cause and fix the combined code so the checks pass; do not revert either side's intended behaviour. Do not run git merge/rebase/reset yourself.`;
    } else if (m.clean) {
      deps.log("system", "integration branch merged cleanly into the task branch; validating the combined state");
      const v = await commitAndValidate(lease, deps, l, cwd, key, docsOnlyFor(lease));
      if (!v.failure) {
        deps.log("system", "studio validation passed; no agent needed");
        return {
          ...base(),
          summary: "merged cleanly; studio validation passed",
          commit: v.head,
          diffStat: v.diffStat,
          gates: v.gates,
          commands: v.commands,
          output: { summary: "Integration branch merged without conflicts; studio validation passed", filesChanged: [], testsAdded: [], incomplete: [], rootCause: null, notes: "", verificationPending: [], needsUserDecision: [], studioWarnings: v.warnings },
        };
      }
      deps.log("system", "studio validation of the merged state failed; running the agent to fix the combined result");
      baseNote += `\n\nNOTE: the integration branch merged into your task branch without conflicts, but the studio's validation of the combined result FAILED (a regression from combining both sides). Find the root cause and fix the combined code so the checks pass; do not revert either side's intended behaviour. Do not run git merge/rebase/reset yourself.\n\n${untrusted("validation output", truncateMiddle(v.failure.output, 6000))}${v.warnings ? `\n\n${untrusted("studio validation warnings", v.warnings)}` : ""}`;
    } else {
      deps.log("system", `conflicts: ${m.conflicts.join(", ")}`);
    }
  }

  const runtime = await buildRuntimeContext(lease, cwd, deps.fetchInputImage);
  // Function replacement: repository text may contain `$&`, `$'` etc. which a string replacement would expand.
  const prompt = a.prompt.replace(RUNTIME_CONTEXT_MARKER, () => runtime.text) + baseNote;
  const mcp = resolveMcp(a.mcpServers ?? [], provider.supportsMcp === true, deps);
  deps.log("system", `running ${provider.name} (${a.mode}) in ${cwd}${mcp.length ? ` with MCP: ${mcp.map((m) => m.name).join(", ")}` : ""}`);
  const res = await provider.execute({
    executionId: lease.executionId,
    cwd,
    mode: a.mode,
    systemPrompt: a.systemPrompt,
    prompt,
    outputSchema: a.outputSchema,
    // Becomes a CLI argument: only well-formed model ids pass (defence in depth; the control plane validates too).
    model: isValidModelId(a.model) ? a.model : null,
    timeoutMs: a.timeoutMs,
    allowNetwork: a.allowNetwork,
    resumeSessionId: a.resumeSessionId,
    images: runtime.images,
    mcpServers: mcp,
    signal: deps.signal,
    onEvent: (e) => deps.log(e.stream, e.text),
  });
  const common = { provider: a.provider, sessionId: res.sessionId, usage: res.usage };
  if (res.status === "cancelled") return { ...base(), ...common, status: "cancelled", failureClass: "cancelled", error: "cancelled" };
  if (res.status === "failed") return fail(res.failureClass ?? "provider_failure", res.error ?? "agent failed", { ...common, retryAfterMs: res.retryAfterMs, summary: truncateMiddle(res.text, 2000) });

  if (a.mode !== "code") {
    return { ...base(), ...common, output: res.output, summary: truncateMiddle(res.text, 2000) };
  }

  // Code tasks: commit, then validate independently of the agent's claims. Nothing with conflict
  // markers is ever committed (an unresolved merge stays in progress for the next attempt).
  const markers = await conflictMarkerFiles(cwd, t.baseBranch ?? INTEGRATION_BRANCH);
  if (markers.length) {
    return fail(t.type === "conflict" ? "integration_conflict" : "implementation_bug", `conflict markers remain in: ${markers.join(", ")}. Resolve every conflict block before finishing.`, common);
  }
  const report = (res.output ?? {}) as Record<string, unknown>;
  const v = await commitAndValidate(lease, deps, l, cwd, key, docsOnlyFor(lease), `${t.type === "repair" ? "fix" : t.type === "docs" ? "docs" : "feat"}(${key}): ${t.title}`.slice(0, 200));
  if (v.failure) return validationFailure(v, v.failure, { ...common, output: { ...report, validationOutput: v.failure.output, studioWarnings: v.warnings } });
  const commit = deliveredCommit(v.sha, v.files, v.head);
  return { ...base(), ...common, output: { ...report, studioWarnings: v.warnings }, summary: String(report.summary ?? res.text).slice(0, 2000), commit, diffStat: v.diffStat, gates: v.gates, commands: v.commands };
}

interface ValidationFailure {
  summary: string;
  output: string;
  environment: boolean;
}

/** Docs tasks, and conflict/integrate tasks of a docs target, are validated with the docs subset. */
function docsOnlyFor(lease: LeasedTask): boolean {
  return lease.task.type === "docs" || lease.task.input.docsOnly === true;
}

/** Section headings of studio validation warnings (the prompts tell reviewers how to treat each). */
const COMPANION_HEADING = "## Companion files missing from the branch";
const REWRITTEN_HEADING = "## Tracked files rewritten by the validation (informational)";

interface WorktreeValidation {
  gates: GateResult[];
  failure: ValidationFailure | null;
  /** Side effects of the validation the studio undid and the agent/reviewer should know about; null when none. */
  warnings: string | null;
}

/**
 * Studio validation of a worktree: the gates, and the failure (null when nothing failed or was blocked).
 * The validated tree stays the committed one: untracked, not ignored files that appeared during
 * validation (build outputs, reports) are removed, and tracked files the validation modified are
 * restored; files that were already untracked or modified before are left alone. Removed `X.meta`
 * files next to a tracked `X` (companion files generated by the project's tooling) and restored files
 * are reported as warnings, with the generated content, so the agent can commit them.
 */
async function validateWorktree(lease: LeasedTask, deps: ExecutorDeps, cwd: string, commands: CommandOutcome[], docsOnly: boolean): Promise<WorktreeValidation> {
  const untrackedBefore = new Set(await untrackedFiles(cwd));
  const modifiedBefore = new Set(await modifiedTrackedFiles(cwd));
  let gates: GateResult[];
  const notes: string[] = [];
  try {
    gates = await quickValidate(lease, deps, cwd, commands, docsOnly);
    // Results of an aborted validation (runs killed or cancelled while waiting for Unity) say nothing about
    // the code: never report them as a failed validation (executeTask turns this into a cancellation).
    if (deps.signal.aborted) throw new Error("cancelled during studio validation");
  } finally {
    const produced = (await untrackedFiles(cwd).catch(() => [] as string[])).filter((f) => !untrackedBefore.has(f));
    const companions = await companionFiles(cwd, produced);
    for (const f of produced) rmSync(join(cwd, f), { force: true });
    if (produced.length) deps.log("system", `removed ${produced.length} untracked file(s) produced by the validation (e.g. ${produced.slice(0, 3).join(", ")})`);
    if (companions.length) {
      notes.push(
        truncateMiddle(
          `${COMPANION_HEADING}\nThe project's tooling generated ${companions.length} companion file(s) next to tracked files that are not committed on this branch (the studio removed them after validation, so the validated and integrated tree lacks them). If they belong in the repository, commit them with this content:\n` +
            companions
              .slice(0, 40)
              .map((c) => `--- ${c.path}\n${c.content}`)
              .join("\n") +
            (companions.length > 40 ? `\n(... ${companions.length - 40} more)` : ""),
          8000,
        ),
      );
    }
    const modified = (await modifiedTrackedFiles(cwd).catch(() => [] as string[])).filter((f) => !modifiedBefore.has(f));
    if (modified.length) {
      // The rewritten form (diff against the commit), so the implementer can decide whether it is canonical.
      const diffs: string[] = [];
      for (const f of modified.slice(0, 3)) diffs.push(truncateMiddle((await git(cwd, ["diff", "HEAD", "--", f]).catch(() => ({ out: "" }))).out || "(binary or unavailable)", 2000));
      try {
        await restoreTrackedFiles(cwd, modified);
      } catch (e) {
        // Continuing would validate/commit a tree the studio did not validate: an infrastructure failure.
        throw new Error(`could not restore ${modified.length} tracked file(s) modified by the studio validation (${modified.slice(0, 5).join(", ")}): ${(e as Error).message}`);
      }
      deps.log("system", `restored ${modified.length} tracked file(s) the validation modified (e.g. ${modified.slice(0, 3).join(", ")})`);
      notes.push(
        `${REWRITTEN_HEADING}\nThe validation rewrote ${modified.length} committed file(s); the studio restored them to the committed content:\n${modified.slice(0, 40).map((f) => `- ${f}`).join("\n")}${modified.length > 40 ? `\n(... ${modified.length - 40} more)` : ""}\n\nRewritten form (diff against the commit${modified.length > 3 ? ", first 3 files" : ""}):\n${diffs.join("\n")}`,
      );
    }
  }
  const warnings = notes.length ? notes.join("\n\n") : null;
  if (warnings) deps.log("system", `studio validation warnings:\n${truncateMiddle(warnings, 2000)}`);
  const failed = gates.filter((g) => g.status === "failed" || g.status === "blocked");
  if (!failed.length) return { gates, failure: null, warnings };
  const output = failed.map((g) => `### ${g.gate}: ${g.summary}\n${g.command ?? ""}\n${truncateMiddle(g.output ?? "", 8000)}`).join("\n\n");
  return { gates, failure: { summary: `studio validation failed: ${failed.map((g) => `${g.gate} ${g.status}`).join(", ")}`, output, environment: failed.every((g) => g.status === "blocked") }, warnings };
}

/** New `X.meta` files whose `X` is a tracked file or directory, with their (truncated) content. */
async function companionFiles(cwd: string, produced: string[]): Promise<Array<{ path: string; content: string }>> {
  const candidates = produced.filter((f) => f.endsWith(".meta"));
  if (!candidates.length) return [];
  const tracked = new Set<string>();
  for (const f of await trackedFiles(cwd).catch(() => [] as string[])) {
    tracked.add(f);
    for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) tracked.add(f.slice(0, i));
  }
  return candidates
    .filter((f) => tracked.has(f.slice(0, -".meta".length)))
    .map((f) => {
      let content = "";
      try {
        content = readFileSync(join(cwd, f), "utf8");
      } catch {
        content = "(unreadable)";
      }
      if (content.length > 1000) {
        // A long generated file: its identity (the guid line) is what must be kept; the tool regenerates
        // the rest (e.g. Unity rewrites the importer settings of a .meta file that only has its guid).
        const lines = content.split("\n").map((x) => x.trim());
        const guid = lines.find((x) => /^guid:\s*\S/.test(x));
        const version = lines.find((x) => /^fileFormatVersion:\s*\S/.test(x));
        content = guid
          ? `${version ? `${version}\n` : ""}${guid}\n(only the format version and guid lines are shown; the tool that generated the file, e.g. Unity, regenerates the rest when it is missing)`
          : `${content.slice(0, 1000)}\n(... truncated)`;
      }
      return { path: f, content };
    });
}

interface Validated {
  sha: string | null;
  head: string | null;
  files: string[];
  diffStat: string;
  gates: GateResult[];
  commands: CommandOutcome[];
  failure: ValidationFailure | null;
  warnings: string | null;
}

/** Commits the task worktree (if anything changed), pushes it when a remote is configured and validates it. */
async function commitAndValidate(lease: LeasedTask, deps: ExecutorDeps, l: RepoLayout, cwd: string, key: string, docsOnly: boolean, message = `chore(${key}): merge the integration branch`): Promise<Validated> {
  const t = lease.task;
  const sha = await commitAll(cwd, message, l.repoPath);
  const d = await diffAgainst(cwd, t.baseBranch ?? INTEGRATION_BRANCH, 2000);
  if (lease.project.gitRemote && t.branch) await pushBranch(cwd, "origin", t.branch);
  const commands: CommandOutcome[] = [];
  const v = await validateWorktree(lease, deps, cwd, commands, docsOnly);
  return { sha, head: sha ?? (await headSha(cwd)), files: d.files, diffStat: d.stat, gates: v.gates, commands, failure: v.failure, warnings: v.warnings };
}

/** A failed studio validation: never a success. Blocked gates only (missing tooling) are an environment failure. */
function validationFailure(v: Validated, failure: ValidationFailure, extra: Partial<Completion>): Completion {
  return fail(failure.environment ? "environment_failure" : "implementation_bug", `${failure.summary}\n${truncateMiddle(failure.output, 6000)}`, {
    output: { validationOutput: failure.output, studioWarnings: v.warnings },
    ...extra,
    commit: v.head,
    diffStat: v.diffStat,
    gates: v.gates,
    commands: v.commands,
  });
}

/**
 * The commit a code task delivers: the one made after this turn, or, when this turn changed nothing
 * (typically a retry), the branch head if earlier attempts left changes on the task branch vs its base.
 */
export function deliveredCommit(sha: string | null, changedFiles: string[], head: string | null): string | null {
  return sha ?? (changedFiles.length ? head : null);
}

/**
 * Independent post-agent validation in the task worktree: install, compile/build, unit tests. For
 * adapters whose tooling cannot run in the agent sandbox (game engines) the agent cannot verify
 * anything itself, so lint and e2e are run here too when the project defines them.
 */
async function quickValidate(lease: LeasedTask, deps: ExecutorDeps, cwd: string, commands: CommandOutcome[], docsOnly: boolean): Promise<GateResult[]> {
  const adapter = await deps.adapters.resolve(cwd, lease.project.adapter);
  const ctx = adapterCtx(lease, deps, cwd, commands, `validate-${lease.task.key}`);
  const caps = await adapter.discoverCapabilities(cwd, ctx);
  if (!caps.commands.install && !caps.commands.build && !caps.commands.test) {
    return [{ gate: "build", status: "not_applicable", summary: "project has no build/test commands yet" }];
  }
  deps.log("system", `validating with adapter ${adapter.id}`);
  const out: GateResult[] = [];
  const install = await adapter.installDependencies(ctx);
  if (install.status === "failed" || install.status === "blocked") return [toGate("build", install)];
  if (adapter.typecheck) {
    const tc = await adapter.typecheck(ctx);
    if (tc.status !== "not_applicable") out.push(toGate("compilation", tc));
  }
  out.push(toGate("build", await adapter.build(ctx)));
  if (docsOnly) return out;
  out.push(toGate("unit_tests", await adapter.test(ctx)));
  if (isStudioVerifiedAdapter(adapter.id)) {
    const lint = await adapter.lint(ctx);
    if (lint.status !== "not_applicable") out.push(toGate("lint", lint));
    if (adapter.e2e && (caps.commands.e2e || ctx.overrides?.e2e)) {
      const e2e = await adapter.e2e(ctx);
      out.push({ ...toGate("e2e_tests", e2e), details: { total: e2e.total, passed: e2e.passed, failed: e2e.failed } });
    }
  }
  return out;
}

export function fileSize(p: string): number | undefined {
  try {
    return statSync(p).size;
  } catch {
    return undefined;
  }
}
