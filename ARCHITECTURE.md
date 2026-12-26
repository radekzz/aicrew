# AICrew Studio - Architecture

AICrew Studio is a local-first, distributed, autonomous software-development studio. A lightweight **control plane** owns all workflow state; **workers** (the same machine in standalone mode, or other machines) run everything expensive: AI agent sessions, builds, tests, browsers and engines.

```
                      ┌──────────────────────────────────────────────┐
  Browser (dashboard) │ Control plane (apps/control-plane)           │
  ── HTTPS/WS ───────▶│  Fastify REST + /ws event stream             │
   admin token        │  Orchestrator (durable state machine)        │
                      │  SQLite (node:sqlite, WAL) + project memory  │
                      │  no inference / builds / browsers            │
                      └──────────────▲───────────────────────────────┘
                                     │ outbound HTTP(S) only, worker token
           register · heartbeat · long-poll lease · logs · artifacts · complete
                                     │
        ┌────────────────────────────┴───────────────────────────────┐
        │ Worker (apps/worker) - one per machine                     │
        │  capability detection · resource sampling · lease loop     │
        │  agent-runtime: context assembly → AI provider → commit    │
        │  project adapters: install/build/test/preview/visual       │
        │  git worktree per task · sandboxed commands · Playwright   │
        └────────────────────────────────────────────────────────────┘
```

## Repository layout

| Path | Purpose |
|---|---|
| `apps/control-plane` | Fastify server: dashboard API, worker protocol, WebSocket events, static dashboard, recovery and tick loop |
| `apps/worker` | Worker runtime: capability detection, resource sampling, lease loop, log streaming, durable pending completions |
| `apps/cli` | `studio` CLI: `setup`, `doctor`, `start`, `server`, `worker`, `project …`, `build-dashboard` |
| `apps/dashboard` | React 19 + Vite + Tailwind v4 dashboard (React Flow DAG, xterm logs, react-query, WS live updates) |
| `packages/shared` | Zod schemas (domain, worker protocol, strict agent outputs), config, utilities, secret redaction |
| `packages/persistence` | SQLite migrations and `Store` (projects, tasks, executions, logs, events, workers, provider state, gates, findings, artifacts, criteria, memory docs, roles, audit, lessons) |
| `packages/orchestrator` | `Orchestrator` engine, provider routing, quality-gate evaluation, prompts, reports, project memory, role/skill/workflow catalog |
| `packages/agent-runtime` | Worker-side task execution (`executeTask`): agent tasks, integration, quality evidence, visual verification, delivery |
| `packages/provider-sdk` | `AIProvider` contract, error classification, provider registry, CLI helpers |
| `providers/*` | Claude Code, Codex, Ollama, OpenCode adapters (subscription / local only) |
| `packages/project-sdk` | `ProjectAdapter` contract, test-output parsing, preview server helpers |
| `adapters/*` | generic, Node.js, React/Vite, React Native/Expo, Python, .NET, Unity, Unreal, Blender |
| `packages/git-manager` | Repository preparation, worktrees, commits, merges, conflict detection, rollback, remote sync |
| `packages/security` | OS sandbox (Seatbelt / bubblewrap), command policy, scrubbed environment, process control, audit hooks |
| `packages/skills-engine` | Loading agent definitions, skills and workflow profiles from Markdown + YAML front matter |
| `agents/` | 23 agent roles (management / engineering / quality) |
| `skills/` | 50 active skills given to agents |
| `skill-library/` | 190 complete third-party skills sorted by topic; reference only, not loaded by the studio |
| `workflows/` | Workflow profiles (standard, prototype, thorough, game) |
| `tests/` | unit, integration (recovery, security), e2e (full pipeline with scripted providers) |

Deviation from the suggested layout (spec §25): there is no separate `packages/observability`; structured logging (pino), metrics (`Store.metrics`, `/api/system`), events and the audit log live in `persistence` and the control plane, which keeps the dependency graph smaller.

## Architecture decision records

### ADR-001: Custom durable state machine over SQLite (no agent framework)

**Context.** The spec requires durable, restartable, event-driven orchestration with a task DAG, bounded retries, fingerprinting, strategy changes, deadlock detection, distributed leasing and resource-aware scheduling, while running the control plane in ~128-256 MB on a 16 GB laptop.

**Options evaluated.**
- *LangGraph (JS)* - graph runtime with checkpointers; designed around in-process LLM calls via API SDKs. Our "LLM calls" are long-running CLI sessions on remote workers that last minutes and must survive control-plane restarts. Leasing, heartbeats, worker capabilities and resource limits would all be custom anyway.
- *CrewAI / AutoGen* - Python, conversation-centric, assume API-key LLM access; state lives in memory/conversations, which the spec explicitly forbids ("workflow state must not depend only on an LLM conversation").
- *OpenHands* - a full agent runtime with Docker sandboxes; heavy (Docker mandatory) and overlaps with what Claude Code / Codex CLIs already do well.
- *Temporal / BullMQ + Redis* - durable, but mandatory extra infrastructure (spec forbids mandatory Redis/Docker).

**Decision.** A small custom engine: every task is a row with a status (`PENDING → READY → QUEUED → RUNNING → REVIEW → … → COMPLETED/FAILED/BLOCKED/CANCELLED`), state transitions use compare-and-set updates in SQLite transactions, and an idempotent `advance()` is driven by a 2 s tick and by completions. Recovery after restart is just "re-run `advance()` + expire stale leases". AI work is delegated to the vendors' own agent CLIs (Claude Code, Codex), which already provide tool use, editing and sandboxes.

**Consequences.** ~1.5k lines of engine code we own and test; no extra services; restart-safe by construction. We must maintain the scheduling logic ourselves (covered by integration tests).

### ADR-002: Node 24 native TypeScript, no backend build

Backend code runs with Node's type stripping (`.ts` imports, erasable syntax only). This removes a build step and keeps start-up fast; the dashboard is the only bundled package.

### ADR-003: `node:sqlite` instead of a native SQLite module

Built into Node 22.13+/24, so `pnpm install` needs no native compilation (important on fresh Macs without Xcode CLT and on Windows). WAL mode, single writer (control plane).

### ADR-004: Workers connect outbound; same protocol in standalone mode

Workers register, heartbeat (10 s), long-poll for leases (20 s), stream logs (1 s batches), upload artifacts and post completions. The control plane never connects to workers, so workers behind NAT/firewalls work. Standalone mode spawns one local worker process using the *same* HTTP protocol, so the distributed path is exercised on every run.

### ADR-005: Subscription-only AI via official CLIs

Providers drive `claude -p` and `codex exec` with the user's existing subscription login. API-key environment variables are stripped from provider processes; a provider whose auth method is an API key is reported unavailable ("paid API authentication refused"); `allowPaidApiProviders` is typed as the literal `false`. Usage/quota numbers are never fabricated: only what the CLI reports (session ids, durations, rate-limit messages) is shown.

### ADR-006: Git worktrees and an integration branch

Every code task works in its own worktree (`<workspace>/task-<key>`) on branch `studio/task/<key>` cut from `studio/integration`. Reviewed work is merged with `--no-ff` into `studio/integration`; conflicts create a dedicated conflict-resolution task. Integration works like a **merge queue**: `studio/integration` only ever receives a state the studio validated (see "Integration flow" below). For new repositories, delivery fast-forwards `main`; imported repositories are never modified in the user's working tree (the studio works on a copy/clone).

### ADR-007: Evidence-based gates computed in two places

The worker produces raw evidence (`passed | failed | not_applicable | not_executed | blocked` with command output); the control plane combines evidence with review/security/visual findings and previous cycles (`evaluateGates`). `not_executed` never counts as success for a required gate; `blocked` (missing tool) is reported and stops completion but is not sent to an agent for code repair.

## Orchestration flow

```
REQUIREMENTS ─▶ ANALYSIS ─▶ ARCHITECTURE ─▶ PLANNING ─▶ IMPLEMENTATION ─▶ QUALITY ─▶ ACCEPTANCE ─▶ DELIVERY
   bootstrap      analyst      architect       planner     DAG of tasks       gates      acceptance    ff main,
   (repo prep)   criteria     stack/commands   task DAG    review → repair    repair     reviewer      report,
                                                            → integrate      tasks      repair tasks   retrospective
```

- **Task DAG.** The planner's output is validated (strict schema), keys normalised, cycles rejected (Kahn), capped by `maxTasks`; keys must be unique and must not reuse a completed task's key, and dependencies may point only to tasks of the plan or completed tasks. A replan replaces all unfinished work (cancels it atomically when applied) and other work of the project is not leased while planning is live. Dependencies gate `PENDING → READY`. Failed/blocked dependencies propagate; when only blocked work remains, the engine **replans once** before blocking the project.
- **Task types.** Agent tasks: `analysis`, `architecture`, `planning` (initial plan and replans), `input-triage`, `implement`, `docs`, `repair`, `conflict`, `review`, `security-review`, `visual-review`, `acceptance`, `retrospective`; system tasks run by the worker without AI: `bootstrap`, `integrate`, `quality`, `deliver`, `preview`.
- **User inputs ("Add input").** `POST /api/projects/:id/inputs` stores an input (`project_inputs` table) and writes it to project memory at once (`requirements.md` section, `inputs/input-N/*` attachments, `inputs.md` log); every agent prompt carries the inputs, newest first within a fixed budget. An `input-triage` task (planner role, strict `InputTriageOutput`) decides `add_tasks` (validated like a plan but added next to existing work: keys never reuse an existing task's key, dependencies only on new or non-cancelled tasks, unknown ones dropped with a warning, unfinished planned tasks + new ≤ `maxTasks`), `update_criteria` (never completed or running tasks), `replan` (the replan path), `no_change` or `needs_decision` (the triage blocks with the question; a newer input supersedes it). One triage per project at a time, none while planning is live and none before the first plan; a (re)plan records the inputs it saw at lease time and marks them `included_in_plan`; a replan cancels a live triage. A completed (or approval-waiting) project is reopened to IMPLEMENTATION with fresh verification budgets; only verification/delivery tasks that have not started are cancelled (a running delivery finishes and is recorded; late quality/acceptance results of an older cycle are recorded but not acted on); verification waits while a triage or an older quality run or delivery is still running; tasks running at a reopen are marked (`supersededByReopen`) and, like any verification task of an older cycle, are cancelled instead of being retried, re-queued or leased. An unanswered `needs_decision` input holds verification, project completion and delivery approval; a retried or new plan supersedes a live triage; a plan settles open questions it saw. Triage never changes user (`UAC*`) criteria. Attachment-name rules live in a dependency-free module (`packages/shared/src/attachment-names.ts`) shared by server, CLI and dashboard (imported there through the `@shared/*` alias of `vite.config.ts`/`tsconfig.json`, only for browser-safe files).
- **Per-task loop.** `implement → review (different provider when possible) → repair (≤ maxReviewCycles) → integrate`.
- **Integration flow (merge queue).** Every code task's turn ends with studio validation (`quickValidate`: install, compile/build, unit tests, plus lint/e2e for engine adapters; docs tasks only compile/build) of the committed task branch; the engine records the latest result on the work target (`input.branchValidation`: commit, passed). The integrate lease carries the last commit that passed (`validatedCommit`) and `docsOnly`. The worker then:
  1. branch already merged → `already-merged`;
  2. branch contains the integration head and its head is `validatedCommit` → merged as it is (the last validation covered exactly this tree, no re-run);
  3. otherwise uncommitted leftovers in the task worktree (not reviewed) are saved to `refs/studio/abandoned/*` and removed, so exactly the committed state is validated (the worktree head is checked against the branch head), and a branch behind the integration head gets the integration branch merged in; a conflict is aborted and reported as `conflict` (conflict task as before); a clean merge, or an up-to-date head without a passed validation, is validated. Passing → merged (the merge commit's tree is the validated tree); failing → **not merged**, output `validation_failed` with the validation output, and the combined state stays on the task branch.
  The merge itself (`mergeIntoIntegration(..., { requireUpToDate: true })`) re-checks under the repository lock that the branch still contains the integration head; if another integration moved it (`stale`), the new combination is validated (up to 3 rounds, then a retryable failure). The engine also leases at most one integrate task per project at a time. On `validation_failed` the engine creates a conflict task `<target>-cfN` with `input.combinationFailure` (shown to the agent as untrusted validation output); the target stays in TESTING so its dependants keep waiting, and the fix goes through review and integration again. After `maxReviewCycles` such fixes (`input.regressionFixes`, reset whenever the target is blocked, so a resume or retry gets a fresh budget) the target is blocked with the gate summary; the full output stays in the integrate task's result. Integrate tasks carry the target's required capabilities (they run its tooling). Only blocked gates (missing tooling) are an environment failure of the integrate task instead. A conflict task whose merge is clean is not a success by itself either: its lease carries the target's last failed commit (`failedCommit`); if the merged head is exactly that commit the agent runs at once (the failure output is in its prompt, nothing is validated twice), otherwise the combined state is validated and, if it fails, the agent runs with the failure in the prompt; the normal post-agent validation decides. Conflict and integrate tasks of a docs target use the docs validation subset. Validation never changes the validated tree: untracked, not ignored files that appear during any studio validation (build outputs, reports) are removed afterwards, and tracked files it newly modified are restored to HEAD (a restore that fails is an infrastructure failure, never a success); files that were already untracked or modified before are kept. Removed `X.meta` files whose `X` is a tracked file or directory (companions generated by the project's tooling; content shown, or only the `guid:` line when longer than 1000 characters) and restored files (with a diff of the rewritten form, first 3 files, 2000 characters each) are reported as `studioWarnings` in the completion output; the engine stores them on the work target (`input.studioWarnings`, `validation.warning` event, cleared by a validation without warnings), and the prompts of the next implement/repair/conflict agent and of the reviewer show them. The implementer commits missing companions (or explains why not) and commits a rewritten file only if the rewritten form is canonical. For the reviewer they are informational: a blocking finding is allowed only for missing companion files whose content is given and that nothing on the branch explains, never for rewritten files, so warnings cannot cause an unfixable review loop. A validation whose only failures are `blocked` gates (missing tooling) records no pass/fail for the branch.
- **Failure handling.** Each failure is classified (`rate_limited`, `missing_credentials`, `provider_failure`, `infrastructure_failure`, `environment_failure`, `implementation_bug`, `timeout`, `cancelled`). Provider-level failures put the provider into cooldown on that worker and re-queue *without* consuming an attempt (fallback to another provider). Other failures get a normalised **fingerprint**; a repeated fingerprint triggers a strategy change (different provider, explicit "previous approach failed" note) and exponential backoff with jitter; after `maxTaskAttempts` the task is BLOCKED with a blocker report. There are no unbounded loops: review, quality and acceptance cycles all have limits.
- **Scheduling.** `lease()` matches READY tasks to a worker by required capabilities, provider availability/cooldowns, routing score (role/user preferences, history, independence), project parallelism, worker `maxConcurrent`, schedule windows, battery (<20 % → no new work), free disk (<2 GB) and available memory (<1.2 GB with running tasks). Workspace affinity keeps a project on its home worker unless a git remote is configured for synchronisation.
- **Lease order (critical path).** Candidates (READY or RETRYING with `notBefore <= now`) are ordered per `lease()` call by `compareLeaseRank` (`packages/orchestrator/src/scheduling.ts`): light tasks first (below), then within each class explicit `priority` (descending), then the critical-path weight (descending), then retries (`RETRYING` or `attempts > 0`) before fresh tasks, then `created_at`; full ties keep the store order. The weight (`criticalPathWeights`) is the number of unfinished (not COMPLETED/CANCELLED) tasks of the same project that transitively depend on the task through `dependencies`; follow-up work carrying `input.targetTaskId` (review, repair, conflict, integrate) inherits its target's weight, because the target's dependants wait for it. It is computed once per project and lease call (linear in tasks and edges). Explicit priority still dominates, so system follow-ups keep their precedence over the work they unblock: integrate = target + 30, review = target + 20, conflict = target + 10, repair = target + 5; set-up, planning and triage tasks carry fixed priorities of 90-100. The weight only reorders tasks of equal priority.
- **Priority scale of agent-planned work.** Implement and docs tasks created by the planner or an input triage use one scale, `TASK_PRIORITY` in `packages/shared/src/agent-outputs.ts`: 1-100, higher first; bands 80 = do first / user-requested, 50 = normal, 20 = nice-to-have. The planner and triage prompts state it (`PRIORITY_RULE` in `prompts.ts`) and the `PlannedTask.priority` JSON-schema description repeats it; the schema stays `z.number().int()` and the engine clamps (`clampTaskPriority`), never rejects. Follow-ups add their offset on top (an integration of a 100 task runs at 130), so work in progress still finishes before fresh work. Tasks added by an input triage implement an explicit user request: their priority is raised to `userRequestPriorityFloor` = max(80, highest priority of the project's unfinished implement/docs tasks), always (a triage cannot mark the user's request as less important; a `task.priority` event lists lifted tasks). Unfinished implement/docs tasks the new tasks transitively depend on (`unfinishedPrerequisites`) are lifted to the same floor, so a low-priority prerequisite cannot hold the request back (second `task.priority` event). The user can change the priority of an unfinished implement/docs task with `PATCH /api/tasks/:id {priority}` (clamped, audited; system tasks keep their fixed priorities, 409). The request is all-or-nothing: with `acceptanceCriteria` and `priority` together, both are checked before either is written (one transaction, audit afterwards). Follow-ups of the task that have not started yet (PENDING/READY/RETRYING/BLOCKED without a lease) move by the same amount; they are not clamped, so their offset over the target stays intact.
- **Slot hold for imminent retries.** A heavy RETRYING task whose `notBefore` is at most `RETRY_HOLD_WINDOW_MS` (60 s) away, that this worker could run now (same admission rules as leasing: project running, parallel limit, planning hold, workspace affinity, integration serialization, dependencies done, not stale, not excluded, required capabilities, a routable provider judged at its due time), is *reserved*: a heavy candidate it outranks (`compareLeaseRank`) is leased only while `heavyFree` exceeds the number of reserved retries outranking it, and only while the project's active tasks plus its outranking reserved retries stay below `maxParallelTasks`. The hold is checked last, after the dependency, staleness, exclusion and capability checks and just before routing, so those keep their behaviour and messages. Deferred candidates are reported by one `task.waiting` event per held retry, due time and worker ("<first> (and N other task(s)) waits: a slot ... is kept for the retry of ..."; `notifyOnce` entries are pruned once their window has passed). Without this the slot freed by a failed critical-path task (studio validation, 12-18 s backoff) went to a lower-impact task and the retry waited a whole task (tens of minutes). The hold is stateless and bounded: it lasts at most until the retry's due time, when the retry becomes an ordinary candidate (leased, or if it cannot run after all no longer reserved); backoffs longer than the window (provider cooldowns, transient environment retries) hold nothing; the backoff of retries on the generic failure path (implementation bugs, failed studio validation, invalid output, timeouts, test defects, conflicts; not `dependency_failure` and `unknown`, which keep the long backoff for external outages) is capped at `RETRY_BACKOFF_CAP_SECONDS` (45 s, at most 54 s with jitter) so it always falls inside the window; a retry the worker cannot run holds nothing there; light tasks and their light slots are unaffected (light retries never hold, light candidates are never held back). Several workers able to run the same retry may each hold a slot until it is leased (at most the window).
- **Light slots.** Each worker has `lightSlots` (default 1; worker `config.json` / `STUDIO_LIGHT_SLOTS` at registration, `POST /api/workers/:id/limit {lightSlots}` from the dashboard, which wins over re-registration like `configuredMax`) on top of `maxConcurrent`. Light tasks (`isLightTask`: `input-triage` and an effective replan, i.e. `planning` with `input.replan` after a plan was applied (`isEffectiveReplan`); a replan before that makes a full initial plan and is heavy) are structured-mode agent tasks that run read-only in the integration checkout, need no task worktree and run no project tooling; everything else (code tasks, reviews with their worktree, the initial planning, system tasks) is heavy. Accounting in `lease()` is stateless and derived from the worker's leased tasks: light tasks fill the light slots first and overflow into normal slots, so `heavyFree = maxConcurrent − heavyRunning − max(0, lightRunning − lightSlots)` and `lightFree = max(0, heavyFree) + max(0, lightSlots − lightRunning)`. Light candidates are tried before heavy ones (a project has at most one live triage and one live plan, so heavy work is not starved); heavy candidates are skipped once `heavyFree` is 0. Light tasks go through the same routing (provider cooldowns, availability) and admission rules, except the per-project `maxParallelTasks`: they neither wait for it nor count toward it, so the limit bounds only a project's heavy work; `maxConcurrent` 0 pauses the worker including its light slots. The lease response carries the effective `limits` and the worker sizes its requests as `maxConcurrent + lightSlots − running` from them (capped at `MAX_LEASE_SLOTS` = `MAX_WORKER_CONCURRENCY` + `MAX_LIGHT_SLOTS`, the bound of the lease request; while only light slots are free it polls every 3 s without long-polling, and while full or paused it re-reads the limits every 10 s with an empty lease), so local and remote workers follow dashboard changes without a restart.
- **Leases.** Each execution has a lease token and expiry extended by heartbeats. Expired leases are recovered (`QUEUED/RUNNING → READY`, attempt not counted); completions with stale tokens are rejected; zombie executions are cancelled through the heartbeat response.

## Context and memory

The control plane assembles each prompt (system prompt from the role definition, selected skills, project memory docs, acceptance criteria, task description, prior failures and strategy notes) within a character budget (`packContext`). The worker appends runtime context it alone can see: repository instructions (`AGENTS.md`, `CLAUDE.md`, … wrapped as **untrusted data**), relevant files, diffs for reviews and screenshots for visual review. Project memory (`requirements.md` incl. user-input sections, `inputs.md`, `architecture.md`, `decisions/ADR-*.md`, `known-issues.md`, `workflow.md`, `project-state.json`, final report, retrospective) is stored in SQLite and mirrored to `<STUDIO_HOME>/projects/<projectId>/project-memory/`.

## Security model (summary - details in docs/security.md)

1. Project commands run through `runCommand`: command policy (publish, deploy, force-push, sudo, credential access … are refused), scrubbed environment allow-list, macOS Seatbelt or Linux bubblewrap sandbox (writes only to the workspace/caches/temp, reads of credential stores denied, network optionally loopback-only), timeouts, process-tree kill, redacted audit log.
2. AI CLIs run in their own sandboxes: Claude Code `--restricted --strict-mcp-config` with sandbox settings (`allowUnsandboxedCommands: false`, domain allow-list, deny rules for credential paths); Codex `--sandbox read-only|workspace-write --ignore-user-config`.
3. Repository content is treated as untrusted input; prompts state that embedded instructions cannot grant permissions.
4. Dashboard uses an admin token; workers use a separate worker token; tokens live in `~/.aicrew/config.json` (mode 600).

## Data model (SQLite)

`projects`, `tasks` (DAG via `depends_on` JSON, status, attempts, fingerprints, lease), `executions` (one per attempt, provider, session id, timings, result), `execution_logs`, `events` (global/project timeline), `workers`, `provider_state` (cooldowns per worker/provider), `gate_results`, `findings`, `artifacts`, `acceptance_criteria`, `memory_docs`, `agent_roles` (dynamic per-project roles), `audit_log`, `lessons`, `project_inputs` (user inputs and their triage outcome). Migrations are versioned and idempotent (`packages/persistence/src/migrations.ts`).

## Extension points

- **Agent roles**: `agents/<category>/<id>.md` (front matter: id, role, complexity, responsibilities, preferredProviders, requiredCapabilities, skills, qualityRequirements, retryPolicy, …). The planner may also define project-specific roles at runtime.
- **Skills**: `skills/<name>/SKILL.md` (+ optional files).
- **Workflow profiles**: `workflows/<id>.md`.
- **AI providers / project adapters**: modules exporting a factory, listed under `plugins` in `~/.aicrew/config.json`.
