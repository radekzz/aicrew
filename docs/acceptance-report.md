# Acceptance test report

Status as of 2026-12-13. Legend: ✅ verified (automated test or real run, evidence named), 🟡 partially verified, ⏳ in progress, ⛔ blocked by the environment.

## Automated suite

`pnpm test` → **84/84 passed** (unit 55, integration 28, e2e 1), `pnpm typecheck` clean (backend + dashboard). No AI subscription is used by the suite.

## Mandatory scenarios (SPECIFICATION §27)

| Scenario | Status | Evidence |
|---|---|---|
| **A** New web application | ⏳ / 🟡 | Real run with Claude Code + Codex in progress (see "Real runs"). The full pipeline (analysis → architecture → plan → parallel implementation → review → repair → quality gates with real tests → acceptance → delivery) is verified end-to-end by `tests/e2e/workflow.test.ts` with scripted providers. Visual verification (Playwright, 3 viewports, console/network errors) is implemented and verified with the dashboard itself as target. |
| **B** Existing project maintenance | 🟡 | Import never modifies the user's directory (git-manager works on a copy/clone; unit-tested). Example project with planted defects: `examples/legacy-inventory-api`. A real run was not performed in this session (subscription quota was spent on Scenario A). |
| **C** Unity game | ⛔ / 🟡 | Unity 6000.3.29f1 is installed and discovered; the Unity adapter's batch-mode compile/test/build commands are implemented but not executed (licence + minutes-long editor start; editor version must match the project). Missing versions are reported `blocked`, never passed. Workflow profile `game` (sequential engine work). |
| **D** Provider interruption | ✅ | e2e: provider A returns a rate limit → provider put in cooldown, task re-routed to provider B without consuming an attempt (`provider.fallback` event). Integration: rate limit with only one provider → task waits, attempt not consumed, never a paid API. |
| **E** Worker interruption | ✅ | Integration: worker disappears → lease expires → task re-queued, late completion with stale lease rejected; heartbeats extend leases and cancel superseded executions. Real: worker stopped during a running architecture session → execution `cancelled`, task returned to READY with the attempt refunded, no orphaned `claude` process. |
| **F** Application restart | ✅ | e2e: control plane restarted mid-project, work continues (`studio.recovered`). Real: the studio was restarted three times during the Scenario A run; the project resumed from SQLite state each time. |
| **G** Failed quality gate | ✅ | e2e: an injected failing unit test fails the `unit_tests` gate in quality cycle 1, a repair task fixes it, cycle 2 passes; evidence is the real `npm test` output. Engine regression tests: `not_executed` never counts as passed; a security review that did not run makes the security gate `blocked`. |
| **H** Distributed execution | 🟡 | Workers use the same HTTP protocol in standalone and distributed mode (outbound only, worker token, long-poll leases, artifacts, durable pending completions); capability-based scheduling and per-worker limits are integration-tested with several workers. A second physical machine was not available. |
| **I** Security boundary | ✅ | `tests/integration/security.test.ts` with a malicious repository: OS sandbox denies reading the studio's secrets, writing outside the workspace and network access; command policy refuses publish/deploy/force-push/credential access; secrets never reach project commands; repository instructions are wrapped as untrusted; git worktree integrity blocks config-based escapes; API auth separates admin/worker tokens. Real Claude Code sessions verified: credential files unreadable (exit 1), local servers and git still work. |

## Definition of done (SPECIFICATION §28)

| Item | Status |
|---|---|
| Installable from a clean checkout | ✅ `pnpm install` + `pnpm run setup` verified on an empty `STUDIO_HOME` (config, DB, browser, diagnostics) |
| Dashboard fully functional | ✅ all pages exercised with Playwright against a real control plane (wizard incl. workflow profiles, controls, settings, export, worker limits, logs, quality, artifacts) |
| Claude Code and Codex verified | ✅ live structured output, code mode, sandboxes, auth checks, allow-list environment |
| No paid AI API required | ✅ API-key logins refused, key variables never forwarded, OpenCode disabled until confirmed subscription |
| Autonomous execution, independent review, automated repair | ✅ e2e (scripted providers); ⏳ real run |
| Evidence-based gates | ✅ |
| Parallel execution | ✅ e2e (two implementation tasks in parallel worktrees, merge into integration) |
| State survives restarts | ✅ |
| Distributed workers / capability scheduling / resource limits | ✅ single machine, multiple workers; 🟡 multi-machine |
| Security boundaries implemented and tested | ✅ |
| At least one real project completes autonomously | ⏳ Scenario A in progress |
| Technology adapters tested where tooling is available | ✅ Node, React/Vite, Python, .NET, Blender; 🟡 Unity (discovery); ⛔ Unreal (not installed); 🟡 RN/Expo (unit level) |
| Documentation, known limitations | ✅ README, docs/, ARCHITECTURE, KNOWN_ISSUES, testing.md |

## Independent code review

A separate reviewer agent reviewed the backend over six iterations (read-only, reproducing findings with scripts). 6 blockers (workflow stalls after merge conflicts, resume, blocked replan/acceptance/delivery; git-config sandbox escapes in task and integration worktrees; a paid-API path through OpenCode), 8 major and several minor findings were fixed and re-verified. Final verdict: approve.

## Real runs

### Scenario A - "Create a responsive task management application with authentication, projects, Kanban boards, filtering and persistent storage."

Workflow `standard`, providers Claude Code (Max subscription) + Codex (ChatGPT), isolated `STUDIO_HOME`.

| Step | Result |
|---|---|
| Bootstrap | ✅ repository initialised, integration worktree |
| Analysis (Claude Code, ≈ 5 min) | ✅ product specification and 20+ measurable acceptance criteria (e.g. registration validation, drag-and-drop persistence with contiguous positions, keyboard-only moves with aria-live announcements, AND-combined filters, persistence across API restarts, no overflow at 360/768/1440 px, zero serious axe violations) |
| Architecture | ⏳ the first attempts spent 16-20 min building feasibility prototypes; this exposed four defects that were fixed (compound shell commands refused in headless mode, localhost listening blocked, orphaned background servers, missing read-deny for shell commands) and the architect prompt was time-boxed |
| Remaining phases | ⏳ see PROGRESS.md for the latest state |
