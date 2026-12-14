# Progress

Updated after every significant milestone. Dates are local (CET).

## 2026-12-13

### Foundation and environment
- Environment inspected; provider CLIs probed live (Claude Code 2.1.263, Codex 0.156.1): structured output, sandboxes, restricted mode, auth status. User's global `CLAUDE.md` confirmed not to leak into restricted agent sessions.
- ADRs written (ARCHITECTURE.md). Monorepo with Node-native TypeScript, `node:sqlite`, Zod v4.

### Core
- Shared schemas, persistence (15 tables, idempotent migrations), security package (Seatbelt/bwrap sandbox, command policy, env scrubbing, redaction, audit), git manager (worktrees, integration branch, conflict handling, rollback, remote sync).
- Provider SDK + Claude Code, Codex, Ollama, OpenCode providers; routing with cooldowns, history and reviewer independence.
- Project SDK + 9 adapters (generic, Node, React, RN/Expo, Python, .NET, Unity, Unreal, Blender).
- 23 agent roles, 21 skills, 4 workflow profiles - all data-driven (Markdown + YAML).
- Orchestrator engine (durable state machine, DAG, review/repair/quality/acceptance cycles, fingerprints, backoff, strategy change, replanning, blocker reports, retrospectives with reviewable lessons).
- Agent runtime (worker side): context assembly with untrusted wrapping, quality evidence (install/build/typecheck/lint/tests/e2e/audit/docs), visual verification with Playwright (3 viewports, console/network errors, a11y basics, overflow, timings).
- Control plane (REST + WebSocket + worker protocol + static dashboard), worker runtime (capabilities, resources incl. battery/disk/memory, long-poll leases, durable pending completions), CLI (`setup`, `doctor`, `start`, `server`, `worker`, `project`), `pnpm dev`.

### Verification
- `pnpm test`: unit (adapters, core, sandbox profiles), integration (recovery/scheduling - Scenarios E/F; security - Scenario I), e2e (full pipeline with scripted providers - Scenarios D/F/G). See testing.md.
- Defects found by the tests and fixed:
  - Seatbelt profile re-opened internet access through a `(local ip "localhost:*")` rule (security).
  - Invalid agent output (e.g. cyclic plan) was classified as a provider outage, causing cooldown instead of a counted attempt.
  - pytest summary parsing order; Node 24 `node --test <dir>` behaviour; Playwright headless-shell revision detection; macOS free-memory under-reporting (now `vm_stat`).
  - Long-poll lease returned after 0.5 s because `req.raw.destroyed` is always true after a POST body is read (found in the first real run; now watches the response `close` event).
  - Retry-after parsing ignored plural units ("in 2 hours").
- Adapter smoke tests against real toolchains: Python, .NET, Blender passed; Unity editor discovery OK; Unreal not installed.
- Control plane idle footprint measured: 134 MB RSS, ~0.5 % CPU (see docs/performance.md).

### Hardening round (independent review, 6 iterations, final verdict: approve)
- Workflow progression can no longer stall: blocked planning/acceptance/delivery tasks block the project; resume from QUALITY/ACCEPTANCE/DELIVERY goes through REPAIR with fresh budgets; review rounds and delivery keys are never reused.
- Security: Claude agents get `sandbox.filesystem.denyRead` for secrets outside the workspace (verified with a real session: ~/.aws, ~/.ssh and studio config unreadable); Codex agent commands run without network; git worktree integrity checks (fsmonitor/filter planting rejected); `gh release/repo/pr merge/secret` blocked; artifact route hardened; OpenCode is opt-in.
- Orphan cleanup: every agent/check process carries `AICREW_PROC_TAG` and is reaped on finish/stop (dev servers left by agents are killed).
- Workflow profiles (`workflows/*.md`: standard, prototype, thorough, game) in CLI and dashboard wizard.
- Fixes: `.env` loading, natural sort of acceptance criteria, Fastify request-log deprecation, `pnpm typecheck`/`build` without global pnpm.
- Evidence: `pnpm typecheck` exit 0, `pnpm build` OK, `pnpm test` 84/84, clean `pnpm run setup` + `doctor` on an empty STUDIO_HOME.

### Real autonomous runs
- Scenario A started with real providers (Claude Code + Codex). Results: docs/acceptance-report.md.

### Studio folder isolation
- Every project and all studio runtime data live outside the AICrew Studio installation folder (its own git repository). The installation root is located from the code itself (`studioInstallRoot()`: `pnpm-workspace.yaml` + package `aicrew-studio`, never through `node_modules`) and reserved together with `$STUDIO_HOME`, workspaces, data and artifacts (`studioReservedDirs()`).
- Rejected with HTTP 400: a new project folder or imported folder (`localPath`, normalised like `directory`) that is inside or contains a reserved folder, and a projects root inside a reserved folder (a projects root may contain the studio folder; `<root>/<slug>` names that would overlap it are skipped). Paths are compared with symlinks resolved (`realpathSync.native`) and case-folded on macOS/Windows, also for folders that do not exist yet (one helper shared with the sandbox, `canonicalPath`/`foldPathCase`).
- Control plane and workers refuse to start when home, workspaces, data or artifacts folder is inside or contains the installation folder, or the projects folder is inside a reserved folder; a worker fails a bootstrap (`environment_failure`) whose project folder overlaps its own studio folders; existing projects inside the installation folder are reported as a warning at startup.
- Evidence: `tests/integration/projects-dir.test.ts` ("studio installation folder is reserved"), `pnpm typecheck` exit 0, `pnpm test` green.

### Add input (user inputs for running or finished projects)
- `POST/GET /api/projects/:id/inputs` (admin token; text 1..20 000 chars; text-file attachments only: safe names, known text extensions, ≤ 256 KiB each, ≤ 1 MiB total, binary content rejected with 400; cancelled projects 400), `project_inputs` table (migration 2), `ProjectInputRecord`/`AddProjectInputRequest` in `@aicrew/shared`.
- Inputs are written to project memory immediately (`requirements.md` "User input N (date)" sections that survive the analysis rewrite, attachments as memory docs, `inputs.md` log) and every agent prompt includes them, newest first within 16 000 characters (older ones referenced by number).
- New agent task type `input-triage` (planner role, strict `InputTriageOutput`): `add_tasks` without cancelling work (plan-style key/dependency validation, `maxTasks` overflow fails with a clear message), `update_criteria` (project criteria and unfinished tasks only), `replan` (existing path, input as reason), `no_change`, `needs_decision` (blocks; a new input supersedes). One triage at a time, none while planning; planning marks the inputs it saw. Completed / approval-waiting projects reopen with fresh cycle budgets; paused projects triage after Resume. Events `project.input.received|triaged|applied` (+ `project.reopened`).
- Dashboard: **Add input** button and dialog (text + text-file attachments), **Inputs** list on Mission control, constraints editor in the Settings dialog. CLI: `studio project input ID --text ... [--file PATH]...`, `studio project inputs ID`.
- Review round 2: reopen never cancels a running delivery (stale quality/acceptance results ignored, next cycle waits), unanswered input questions block verification/completion/approve-delivery (400), retried plans supersede a live triage, plans settle open questions they saw, triage never changes `UAC*` criteria, shared attachment-name sanitising (dashboard + CLI), prompt truncation never cuts untrusted tags, user-input sections never duplicated from memory docs, CLI usage errors exit 1.
- Review round 3: verification/delivery tasks running at a reopen are marked and cancelled (never retried, re-queued or leased) when they fail, are cancelled or lose their lease; the lease guard cancels verification tasks of older cycles; the next quality cycle waits only for a running quality run or delivery; approve-delivery with an open question returns 409; the dashboard imports the shared module through the `@shared/*` alias.
- Evidence: `tests/integration/inputs.test.ts` (18 tests) and a second e2e test (input to the delivered project reopens it, triage adds a task, verification and delivery run again); `pnpm typecheck` exit 0, `pnpm test` 195/195, `pnpm build` OK.

## Remaining / next
See KNOWN_ISSUES.md for unverified and blocked items.
