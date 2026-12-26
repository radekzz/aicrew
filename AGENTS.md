# AGENTS.md - contributor guide for AICrew Studio

Instructions for humans and coding agents working **on the studio itself**.

## Runtime conventions (important)

- Node.js >= 22.13 (developed on 24). Backend TypeScript runs **directly** with Node's built-in type stripping - there is no build step for `apps/control-plane`, `apps/worker`, `apps/cli`, `packages/*`, `providers/*`, `adapters/*`.
  - Relative imports MUST use the `.ts` extension: `import { x } from "./foo.ts"`.
  - Only *erasable* TypeScript syntax: no `enum`, no `namespace`, no constructor parameter properties (`constructor(private x)`), no `import x = require()`.
  - Use `import type` for type-only imports (`verbatimModuleSyntax`).
- Workspace packages are referenced as `@aicrew/<name>` with `"exports": {".": "./src/index.ts"}`.
- Persistence uses the built-in `node:sqlite` (no native modules). Run node with `--disable-warning=ExperimentalWarning`.
- Validation with `zod` v4. Agent structured outputs must be **strict** (all properties required, nullable instead of optional) because Codex only accepts strict JSON Schemas.
- The dashboard (`apps/dashboard`) is the only package with a build step (Vite).

## Commands

```bash
pnpm install
pnpm run setup        # creates ~/.aicrew/config.json (tokens), DB, checks tools
pnpm typecheck        # tsc for backend + dashboard
pnpm test             # vitest (unit + integration + e2e that do not need AI)
pnpm studio:start     # control plane + local worker + dashboard
pnpm readme:images    # records docs/images again (scripted demo project; add "diagrams" for the diagrams only)
```

## Architecture rules

- The **control plane never runs AI inference, builds, tests, browsers or engines**. Anything expensive is a task leased by a worker.
- Workflow state lives in SQLite, never only in an LLM conversation.
- Every project command goes through `@aicrew/security` `runCommand` with a `SandboxPolicy`. AI CLIs use their own OS sandboxes (Claude Code sandbox settings, Codex `--sandbox`).
- Quality gates are evidence based: `passed | failed | not_applicable | not_executed | blocked`. Never map "not executed" to "passed".
- Do not add mandatory infrastructure (Redis, Docker, brokers, vector DBs).
- Paid API providers stay disabled by default.

## Adding things without touching the engine

- New agent role: add a Markdown file with YAML front matter under `agents/<category>/`.
- New skill: add `skills/<name>/SKILL.md` (front matter: name, description, version, triggers, roles). Keep the body under 3,000 characters (longer text is cut in the prompt; attached files do not reach the agent). An agent gets at most 5 skills, and skills named in its role come first, so leave a role some free places.
- Complete third-party skills belong in `skill-library/<collection>/` (never loaded by the studio), with their licence and a topic in `categories.json`; then run `node scripts/skill-library.ts`.
- New project adapter / AI provider: a module whose default export is a factory; list it in `plugins` in `~/.aicrew/config.json`.
