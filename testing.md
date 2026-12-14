# Testing

## Commands

```bash
pnpm test                # everything: 160 tests (≈ 30 s)
pnpm test:unit           # tests/unit
pnpm test:integration    # tests/integration
pnpm test:e2e            # tests/e2e
pnpm typecheck           # tsc for backend + dashboard
npx vitest run tests/unit/core.test.ts -t "routing"   # a single test
```

Vitest 4 (`vitest.config.ts`): `tests/**/*.test.ts`, process pool `forks`, 60 s test / 120 s hook timeout, Node run with `--disable-warning=ExperimentalWarning` (node:sqlite). No AI subscription, network or GUI is needed for the suite.

## Layout

| File | What it covers |
|---|---|
| `tests/unit/core.test.ts` | failure fingerprinting, context packing, backoff, JSON extraction, slugify, redaction, strict agent schemas, provider error classification (incl. retry-after parsing; a session that cannot be resumed is never a provider failure), Claude Code resume fallback with a fake `claude` binary (fresh session only after Claude's own "No conversation found" error before any tool use, usage of both runs summed, no rerun without remaining time), provider routing (preferences, cooldowns, independence, history, no code edits on chat-only models), quality-gate evaluation (`not_executed` ≠ pass, blocked vs repair, regressions, security), worker schedules (incl. overnight windows), DB migrations, workflow profiles, capability vocabulary normalisation, engine-tooling prompt, delivered commit on unchanged retries |
| `tests/unit/adapters.test.ts` | adapter registry/detection for all technologies, test-output parsers (node:test, vitest, jest, pytest, dotnet, mocha, cargo, NUnit), `0 tests → not_executed`, Unity compiler-server failure (CS2011 on Bee .rsp) classified as a transient environment failure, missing tools → `blocked`, Unity/Unreal discovery, Unity project in a repository subfolder (and not claiming other ecosystems' repositories with a Unity sample), shell quoting of Unity paths, Unity-scale timeouts of command overrides |
| `tests/integration/recovery.test.ts` | Scenario E (lost worker → lease expiry → re-queue, stale completion rejected), heartbeat lease extension and zombie cancel, Scenario F at engine level (restart recovery), capability scheduling, waiting without providers, pause/resume/cancel, resource limits (disk, battery, worker limit), cyclic plan → retries → BLOCKED with report, rate limit → cooldown without consuming an attempt, one plan per project (replan supersedes the original, stale plan results ignored, replan replaces all unfinished work but keeps approved work being merged, plan key/dependency validation, work held while planning), prose capabilities normalised at scheduling, resume/lease respect dependencies, rejected results recorded on the execution, `verificationPending` for engine projects, quality cycle only after integrated work (review-repair helpers do not count), `needsUserDecision` blocks the target without further cycles or replan, delivery approval (`deliveryRequiresApproval`: main held, approve-delivery, a new approval per delivery round, analysis enables it), manual retry clears a pending decision, task acceptance-criteria edits (also on the pending review), transient environment failures retried without charging an attempt (max 3), unresumable session forgotten without cooldown or attempt only for the explicit `session_not_found` class (app texts such as "Session not found" count normally) |
| `tests/integration/security.test.ts` | Scenario I: OS sandbox denies reading the studio's secrets and writing outside the workspace and blocks network; command policy; secrets never reach project commands; log redaction; repository instructions wrapped as untrusted; Claude Code / Codex isolation flags; API-key login refused; API auth (admin vs worker token, no query tokens); git worktree integrity (planted fsmonitor / filter driver in task and integration worktrees); reaping of orphaned background processes; project commands cannot use or take over the shared C# compiler-server socket (`/tmp/<43-char hash>`, macOS) while other sockets and /tmp files work |
| `tests/integration/git-sync.test.ts` | reused task branches are synced with the integration branch before an agent runs: fast-forward without own commits (uncommitted leftovers saved to `refs/studio/abandoned/*`, ignored caches kept), merge with own commits, conflicts left for the agent and reported again after an interrupted attempt (never auto-committed), conflict-marker detection only for real blocks in files the task changed, and through the real executor: an agent turn that leaves markers fails and commits nothing |
| `tests/integration/catalog-providers.test.ts` | user catalog (roles and skills in `$STUDIO_HOME/catalog`): create, override of a built-in, reset, delete protection, repository untouched, file modes, path traversal / invalid ids, invalid definitions, symlinked folders refused; provider model id validation; effective provider order and model selection; scheduler respects globally disabled providers and default models and waits when all are disabled; re-detect delivered once via the heartbeat; HTTP API (auth, 201/400/409, override and reset, provider settings saved to `config.json` with other keys kept, paid-API flag rejected, re-detect, audit entries) |
| `tests/integration/inputs.test.ts` | "Add input": inputs persisted to project memory at once (requirements.md sections kept across a rewrite, attachments as memory docs, inputs.md log) and shown newest first to later agents within a budget; triage `add_tasks` adds tasks without cancelling running/pending work (unknown deps dropped with a warning), key/dependency validation retries, `maxTasks` overflow fails the triage clearly; `update_criteria` never touches completed tasks; `replan` goes through the replan path; `needs_decision` blocks and a new input supersedes it; one triage at a time, none while planning, planning marks the inputs it saw; paused/cancelled projects; completed and approval-waiting projects reopen; HTTP API validation (size, binary, names, total, cancelled project, auth); a reopen never cancels a running delivery (stale quality/acceptance results ignored, new cycle and delivery round follow); unanswered questions block verification, completion and approve-delivery; a retried plan supersedes a live triage; a plan settles open questions it saw; `UAC*` criteria untouched; stale deliver/quality after a reopen cancelled instead of retried or re-leased (no budget consumed), older-cycle verification never leased; attachment-name sanitising and prompt truncation that never cuts untrusted tags |
| `tests/e2e/workflow.test.ts` | Full pipeline through the real control plane HTTP API and a real `WorkerRuntime`: two scripted providers (`tests/fixtures/fake-a.ts`, `fake-b.ts`) write real code into a real git repository; covers bootstrap → analysis → architecture → planning → parallel implementation → independent review → repair → integration → quality gates (real `npm test`) with an injected failing test and automated repair → acceptance → delivery, plus a provider rate limit with fallback (Scenario D) and a control-plane restart mid-project (Scenario F); then an input to the delivered project reopens it, the triage adds a task (nothing replanned or cancelled) and verification and delivery run again |

## Scripted providers

`tests/fixtures/scripted-provider.ts` implements the `AIProvider` contract deterministically: it answers every task type with valid structured output and, for code tasks, writes real files and tests into the worktree. Behaviour is controlled through `globalThis.__scripted` (`rateLimitOnce`, `injectFailingTest`, `delayMs`, `triage` = output of input triages, default `no_change`; `prompts` records the latest prompt per task key) and every call is recorded so tests can assert which provider ran what. They are loaded as plugins, exactly like third-party providers.

## Manual / real-provider verification

Real Claude Code / Codex runs consume subscription quota and are therefore not part of `pnpm test`. Run them manually:

```bash
STUDIO_HOME=/tmp/aicrew-real STUDIO_PORT=4417 pnpm studio:start
pnpm studio project create --name demo --assignment "…" --workflow prototype   # with STUDIO_HOME/PORT set as above
```

Results of the runs performed during development are in `docs/acceptance-report.md`.

## Adding tests

- Engine behaviour: build a `Store` on a temp file + `Orchestrator` + `Catalog` and drive `lease()` / `complete()` directly (see `recovery.test.ts` helpers).
- Anything security related goes into `security.test.ts`, guarded with `describe.skipIf(!sandboxSupport().available)` when it needs the OS sandbox.
- Use temp directories (`mkdtempSync`) and an isolated `STUDIO_HOME`; never touch `~/.aicrew`.
