# CLAUDE.md

Guidance for Claude Code (and other coding agents) working on the AICrew Studio repository itself.

Read **AGENTS.md** first: runtime conventions (Node native TypeScript, `.ts` imports, erasable syntax only, strict Zod output schemas), commands and architecture rules apply to every change.

Key documents:
- `SPECIFICATION.md` - the specification and documented deviations
- `ARCHITECTURE.md` - components, ADRs, orchestration flow
- `IMPLEMENTATION_PLAN.md`, `PROGRESS.md` - what is done and how it was verified
- `KNOWN_ISSUES.md` - limitations; update it when you find or fix one
- `testing.md` - test layout and how to run them

Rules:
- Run `pnpm typecheck` and `pnpm test` after changes. The e2e test needs no AI subscription (scripted providers).
- Never weaken the security layers (sandbox profile, command policy, env scrubbing, provider flags) without a test in `tests/integration/security.test.ts` proving the new behaviour is still safe.
- Never add code paths that use paid AI APIs or extract CLI credentials.
- Do not report a quality gate as passed without evidence.
- This repository's git history is managed by its owner: do not create commits or branches unless asked.
