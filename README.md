# AICrew Studio

<p align="center">
  <img src="docs/images/overview.png" alt="You write what you want in plain words. AICrew Studio, on your computer, plans it, several AI agents build it at once and review each other's work, the studio checks it with real builds, tests and a browser, and failed checks are repaired. You get a finished project in a Git repository with a report." width="100%">
</p>

AICrew Studio turns a written assignment into a working software project. You describe what you want. A team of AI agents plans it, writes the code and reviews each other's work, while the studio runs the real builds and tests and sends failures back for repair.

It works with the Claude Code and Codex subscriptions you already have. It never uses paid API keys.

## How it works

**1. You describe the project.** A name and a few sentences are enough. You can also point it at an existing repository, or ask for a small Unity game.

<p align="center">
  <img src="docs/images/new-project.png" alt="New project window with a project name and a two-line assignment for a task board." width="100%">
</p>

**2. The crew plans and builds it.** One agent turns your text into goals that can be checked, another designs the solution, and a planner splits it into tasks. Tasks that don't depend on each other run at the same time. You can watch, pause or add a new wish at any moment.

<p align="center">
  <img src="docs/images/mission-control.png" alt="Mission control: a graph of tasks, some completed and three running at the same time, with the agents working on them listed on the right." width="100%">
</p>

**3. Every change is tested and reviewed.** The agent that wrote the code never approves it.

<p align="center">
  <img src="docs/images/task-loop.png" alt="Steps of one task: an agent builds, the studio tests, a separate agent reviews, then the change is merged. Failed tests or a problem found by the reviewer send the task back to the build step." width="100%">
</p>

**4. The whole project is checked.** The studio builds it, runs all tests and, for web apps, opens it in a browser on phone, tablet and desktop sizes. Below, the first round found that the app did not fit on a phone. It was repaired and the second round passed.

<p align="center">
  <img src="docs/images/quality-center.png" alt="Quality center after two rounds: every check that applies has passed, with its result next to it." width="100%">
</p>

**5. You get the result.** A Git repository on your disk with the code, tests and README, and a report that says what was checked and how. If a check could not run, the report says so.

<p align="center">
  <img src="docs/images/result.png" alt="The finished task board in desktop and phone size, photographed by the studio." width="100%">
</p>

<sub>The screenshots show a small demo project. Its agents follow a script so the pictures can be recorded again without an AI subscription. The Git work, builds, tests and browser checks in them are real.</sub>

## Good to know

- **Runs on your machine.** Projects stay on your disk. The agents send what they work on to the AI service you signed in to.
- **Survives restarts.** Progress is saved all the time. Stop the studio, start it later and it continues.
- **Keeps agents contained.** On macOS, project commands run in a sandbox that hides your passwords and keys. The Linux sandbox has not been tested on a real machine yet, and Windows has none. Nothing is published, deployed or bought without you. See [docs/security.md](docs/security.md).
- **Can use more computers.** One computer runs the studio and others can join as workers, for example a Mac with Xcode.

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
| [docs/remote-access.md](docs/remote-access.md) | control from a phone (Tailscale, Remote Control, screen), autostart on macOS |
| [docs/security.md](docs/security.md) | sandboxing, credentials, prompt injection, paid-API protection |
| [skill-library/README.md](skill-library/README.md) | all skills sorted by topic: the active ones and a library of third-party originals |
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
| `pnpm remote` | before you leave: turns on the studio, Tailscale and keep-awake, prints the address for the phone |
| `pnpm server:start` | control plane only (distributed mode) |
| `pnpm worker:start` | worker only (`STUDIO_SERVER_URL`, `STUDIO_WORKER_TOKEN`) |
| `pnpm dev` | development mode with hot reload |
| `pnpm test`, `pnpm typecheck` | tests and type checks |
| `pnpm studio project create/list/status/pause/resume/cancel` | project control from the terminal |
