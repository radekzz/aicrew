import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
import { addProtectedRoots, workspaceKeepPaths, type SandboxPolicy } from "@aicrew/security";
import {
  commitAll,
  diffAgainst,
  ensureTaskWorktree,
  fastForwardMain,
  fetchBranch,
  conflictMarkerFiles,
  headSha,
  INTEGRATION_BRANCH,
  mergeIntegrationIntoTask,
  syncTaskBranchWithBase,
  mergeIntoIntegration,
  prepareRepository,
  pushBranch,
  removeWorktree,
  type RepoLayout,
  registerWorktree,
} from "@aicrew/git-manager";
import { RUNTIME_CONTEXT_MARKER } from "@aicrew/orchestrator";
import { buildRuntimeContext, ensureStudioExclude } from "./context.ts";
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

async function integrate(lease: LeasedTask, deps: ExecutorDeps): Promise<Completion> {
  const l = await layoutFor(lease, deps);
  const branch = lease.task.branch!;
  if (lease.project.gitRemote) await fetchBranch(l.repoPath, "origin", branch);
  const r = await mergeIntoIntegration(l, branch, `merge(${lease.task.input.worktreeKey}): integrate ${branch}`);
  deps.log("system", `${r.status}: ${r.message.slice(0, 500)}`);
  if (r.status === "merged" || r.status === "already-merged") {
    if (lease.project.gitRemote) await pushBranch(l.integrationPath, "origin", INTEGRATION_BRANCH);
    // Free disk: the task worktree (incl. node_modules) is no longer needed.
    const wt = join(l.projectDir, `task-${String(lease.task.input.worktreeKey)}`);
    if (existsSync(wt)) await removeWorktree(l, wt).catch(() => {});
  }
  return { ...base(), summary: `${r.status} ${branch}`, output: { status: r.status, sha: r.sha, conflicts: r.conflicts, message: r.message }, commit: r.sha };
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

  // Conflict resolution: bring the integration branch in first; may be clean.
  if (t.type === "conflict") {
    const m = await mergeIntegrationIntoTask(cwd, l.repoPath);
    if (m.clean) {
      const sha = await headSha(cwd);
      deps.log("system", "integration branch merged cleanly into the task branch; no agent needed");
      return { ...base(), summary: "merged cleanly", commit: sha, output: { summary: "Integration branch merged without conflicts", filesChanged: [], testsAdded: [], incomplete: [], rootCause: null, notes: "", verificationPending: [], needsUserDecision: [] } };
    }
    deps.log("system", `conflicts: ${m.conflicts.join(", ")}`);
  }

  const runtime = await buildRuntimeContext(lease, cwd);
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
  const sha = await commitAll(cwd, `${t.type === "repair" ? "fix" : t.type === "docs" ? "docs" : "feat"}(${key}): ${t.title}`.slice(0, 200), l.repoPath);
  const d = await diffAgainst(cwd, t.baseBranch ?? INTEGRATION_BRANCH, 2000);
  if (lease.project.gitRemote && t.branch) await pushBranch(cwd, "origin", t.branch);
  const commands: CommandOutcome[] = [];
  const validation = await quickValidate(lease, deps, cwd, commands, t.type === "docs");
  const failed = validation.filter((g) => g.status === "failed" || g.status === "blocked");
  const head = sha ?? (await headSha(cwd));
  if (failed.length) {
    const out = failed.map((g) => `### ${g.gate}: ${g.summary}\n${g.command ?? ""}\n${truncateMiddle(g.output ?? "", 8000)}`).join("\n\n");
    const env = failed.every((g) => g.status === "blocked");
    return fail(env ? "environment_failure" : "implementation_bug", `studio validation failed: ${failed.map((g) => `${g.gate} ${g.status}`).join(", ")}\n${truncateMiddle(out, 6000)}`, {
      ...common,
      commit: head,
      diffStat: d.stat,
      gates: validation,
      commands,
      output: { ...report, validationOutput: out },
    });
  }
  const commit = deliveredCommit(sha, d.files, head);
  return { ...base(), ...common, output: report, summary: String(report.summary ?? res.text).slice(0, 2000), commit, diffStat: d.stat, gates: validation, commands };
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
