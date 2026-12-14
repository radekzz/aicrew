# Testing

## Commands

```bash
pnpm test                # everything: 130 tests (≈ 30 s)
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
| `tests/unit/core.test.ts` | failure fingerprinting, context packing, backoff, JSON extraction, slugify, redaction, strict agent schemas, provider error classification (incl. retry-after parsing), provider routing (preferences, cooldowns, independence, history, no code edits on chat-only models), quality-gate evaluation (`not_executed` ≠ pass, blocked vs repair, regressions, security), worker schedules (incl. overnight windows), DB migrations, workflow profiles, capability vocabulary normalisation, engine-tooling prompt, delivered commit on unchanged retries |
| `tests/unit/adapters.test.ts` | adapter registry/detection for all technologies, test-output parsers (node:test, vitest, jest, pytest, dotnet, mocha, cargo, NUnit), `0 tests → not_executed`, missing tools → `blocked`, Unity/Unreal discovery |
| `tests/integration/recovery.test.ts` | Scenario E (lost worker → lease expiry → re-queue, stale completion rejected), heartbeat lease extension and zombie cancel, Scenario F at engine level (restart recovery), capability scheduling, waiting without providers, pause/resume/cancel, resource limits (disk, battery, worker limit), cyclic plan → retries → BLOCKED with report, rate limit → cooldown without consuming an attempt, one plan per project (replan supersedes the original, stale plan results ignored, replan replaces all unfinished work but keeps approved work being merged, plan key/dependency validation, work held while planning), prose capabilities normalised at scheduling, resume/lease respect dependencies, rejected results recorded on the execution, `verificationPending` for engine projects |
| `tests/integration/security.test.ts` | Scenario I: OS sandbox denies reading the studio's secrets and writing outside the workspace and blocks network; command policy; secrets never reach project commands; log redaction; repository instructions wrapped as untrusted; Claude Code / Codex isolation flags; API-key login refused; API auth (admin vs worker token, no query tokens); git worktree integrity (planted fsmonitor / filter driver in task and integration worktrees); reaping of orphaned background processes |
| `tests/e2e/workflow.test.ts` | Full pipeline through the real control plane HTTP API and a real `WorkerRuntime`: two scripted providers (`tests/fixtures/fake-a.ts`, `fake-b.ts`) write real code into a real git repository; covers bootstrap → analysis → architecture → planning → parallel implementation → independent review → repair → integration → quality gates (real `npm test`) with an injected failing test and automated repair → acceptance → delivery, plus a provider rate limit with fallback (Scenario D) and a control-plane restart mid-project (Scenario F) |

## Scripted providers

`tests/fixtures/scripted-provider.ts` implements the `AIProvider` contract deterministically: it answers every task type with valid structured output and, for code tasks, writes real files and tests into the worktree. Behaviour is controlled through `globalThis.__scripted` (`rateLimitOnce`, `injectFailingTest`, `delayMs`) and every call is recorded so tests can assert which provider ran what. They are loaded as plugins, exactly like third-party providers.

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
