# AICrew Studio

An autonomous, local-first AI software studio. Give it an assignment ("build a responsive task manager with authentication and Kanban boards", "fix the defects in this repository", "make a small Unity game") and a team of AI agents analyses it, designs the architecture, plans a task graph, implements in parallel git worktrees, reviews every change independently, runs real builds/tests/browsers, repairs what fails, verifies acceptance criteria with evidence and delivers the repository with reports.

- **Uses your subscriptions, not paid APIs** - drives the official Claude Code and Codex CLIs (plus optional Ollama/OpenCode). API keys are never used.
- **Durable** - all state in SQLite; stop and restart at any time.
- **Distributed** - one lightweight control plane (~130 MB RAM), any number of worker machines with different capabilities (Xcode, Android, Unity, …).
- **Evidence-based** - quality gates are `passed / failed / not_applicable / not_executed / blocked` from real command output and screenshots, never self-reported.
- **Sandboxed** - project commands in an OS sandbox, credentials hidden, no publishing/deploying/purchasing without you.

## Quick start

```bash
corepack enable
pnpm install
pnpm run setup      # tokens, database, headless browser, dashboard build, diagnostics
claude              # once: /login with your Claude subscription   (and/or)  codex login
npm start           # = pnpm studio:start; starts everything and opens the dashboard in your browser
```

Then create a project in the dashboard, or:

```bash
pnpm studio project create --name "Taskboard" --file examples/assignments/web-taskboard.md
```

### Connect your providers

The studio uses the AI coding CLIs **you** have installed and signed in to; nothing personal is preconfigured. Workers detect them automatically (at start, every 3 minutes and when you press **Re-detect** on the Providers page), and every provider that is installed and signed in is used without any configuration:

| Provider | Install | Connect (run yourself, once) |
|---|---|---|
| Claude Code | `npm install -g @anthropic-ai/claude-code` | `claude`, then `/login` |
| Codex | `npm install -g @openai/codex` | `codex login` |
| OpenCode | `npm install -g opencode-ai` | `opencode auth login` (subscription only; enable with `STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1`) |
| Ollama | https://ollama.com/download | `ollama pull <model>` |

The studio never runs a login or handles your credentials. The dashboard shows a banner until at least one provider is available, and the Providers page has optional settings (disable a provider, default order, default model, Ollama host and per-role Ollama models). See [docs/user-guide.md](docs/user-guide.md#6-providers-and-subscriptions).

## Documentation

| Document | Contents |
|---|---|
| [docs/installation.md](docs/installation.md) | requirements, install, distributed mode, configuration |
| [docs/user-guide.md](docs/user-guide.md) | creating projects, phases, dashboard, controls, results |
| [docs/security.md](docs/security.md) | sandboxing, credentials, prompt injection, paid-API protection |
| [docs/troubleshooting.md](docs/troubleshooting.md) | common problems |
| [docs/acceptance-report.md](docs/acceptance-report.md) | what was verified and how (scenarios A-I) |
| [docs/performance.md](docs/performance.md) | measured resource usage |
| [ARCHITECTURE.md](ARCHITECTURE.md) | components, ADRs, orchestration flow |
| [SPECIFICATION.md](SPECIFICATION.md) | specification and documented deviations |
| [KNOWN_ISSUES.md](KNOWN_ISSUES.md) | limitations, unverified and blocked items |
| [testing.md](testing.md) | test suite |
| [AGENTS.md](AGENTS.md) / [CLAUDE.md](CLAUDE.md) | contributing to the studio itself |

## Commands

| Command | Purpose |
|---|---|
| `pnpm run setup` | first-time setup |
| `pnpm doctor` | diagnostics (tools, sandbox, providers, capabilities) |
| `npm start` / `pnpm studio:start` | control plane + local worker + dashboard, opens the browser |
| `pnpm server:start` | control plane only (distributed mode) |
| `pnpm worker:start` | worker only (`STUDIO_SERVER_URL`, `STUDIO_WORKER_TOKEN`) |
| `pnpm dev` | development mode with hot reload |
| `pnpm test`, `pnpm typecheck` | tests and type checks |
| `pnpm studio project create/list/status/pause/resume/cancel` | project control from the terminal |
