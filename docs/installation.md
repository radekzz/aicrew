# Installation

## Requirements

| Component | Required | Notes |
|---|---|---|
| macOS 13+ or Linux | yes | Windows: runs, but without a command sandbox (see KNOWN_ISSUES.md) |
| Node.js ≥ 22.13 (24 recommended) | yes | uses built-in TypeScript type stripping and `node:sqlite` |
| pnpm (via Corepack) | yes | run `corepack enable` once (or prefix commands with `corepack`, e.g. `corepack pnpm install`); the repo pins `pnpm@12.29.0` |
| git ≥ 2.30 | yes | worktrees |
| Claude Code CLI and/or Codex CLI | at least one | logged in with a **subscription** (Claude Pro/Max, ChatGPT Plus/Pro/Team). API-key logins are refused. |
| Ollama, OpenCode | optional | Ollama for light tasks with local models |
| Project toolchains | optional | Xcode, Android SDK, .NET, Python, Unity, Unreal, Blender … detected automatically per worker |

Disk: ~250 MB for dependencies + ~100 MB for the headless Chromium used by visual checks, plus space for project workspaces.

## Install (single machine)

```bash
git clone <this repository> aicrew && cd aicrew
corepack enable
pnpm install
pnpm run setup        # note: `pnpm setup` (without "run") is a pnpm built-in command
pnpm studio:start
```

`pnpm run setup`:
1. creates `~/.aicrew/config.json` with fresh admin and worker tokens (file mode 600),
2. initialises the SQLite database,
3. installs Playwright's headless Chromium (visual verification),
4. builds the dashboard,
5. runs diagnostics (`pnpm doctor`): Node, git, sandbox, providers and their login state, worker capabilities.

`pnpm studio:start` starts the control plane and a supervised local worker and prints the dashboard URL including the admin token in the URL fragment (`http://127.0.0.1:4317/#token=…`). Open it once; the dashboard stores the token in the browser.

### Connect your providers (once per machine)

Install and sign in to whichever AI coding CLIs you use, on every machine that runs a worker. Nothing else is needed: workers detect installed and signed-in providers automatically and use them.

```bash
npm install -g @anthropic-ai/claude-code && claude    # then /login with your Claude subscription
npm install -g @openai/codex && codex login           # "Sign in with ChatGPT"
npm install -g opencode-ai && opencode auth login     # optional; subscription logins only, see below
ollama pull qwen2.5-coder:7b                          # optional local models (https://ollama.com/download)
pnpm doctor                                           # shows each provider and its login state
```

Detection runs when a worker starts, every 3 minutes, and on demand (dashboard → Providers → **Re-detect**), so a provider you sign in to later is picked up without restarting. OpenCode stays disabled until you set `STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1` for the worker, because its stored credentials may be pay-per-use API keys. The studio never runs a login, never asks for or stores API keys, and never reads CLI credentials.

Optional per-installation overrides (disabled providers, default order, default model per provider, Ollama host and per-role Ollama models) are edited on the Providers page and stored in `config.json` under `providers` and `ollama`.

## Distributed mode (several machines)

On the main machine:

```bash
STUDIO_HOST=0.0.0.0 pnpm server:start      # control plane only (or studio:start to also run a local worker)
cat ~/.aicrew/config.json                  # copy "workerToken"
```

On every worker machine (clone the repository, `pnpm install`, log in to the AI CLIs there):

```bash
STUDIO_SERVER_URL=http://<main-host>:4317 STUDIO_WORKER_TOKEN=<workerToken> pnpm worker:start
```

Workers connect outbound only, so they can sit behind NAT. Use a private network (Tailscale, WireGuard, SSH tunnel) or enable TLS:

```bash
STUDIO_TLS_CERT=/path/cert.pem STUDIO_TLS_KEY=/path/key.pem STUDIO_HOST=0.0.0.0 pnpm server:start
```

A project's workspace lives on one worker (its *home worker*). To let several machines work on the same project, set a git remote in the project settings (`gitRemote`); workers then synchronise task branches through it.

## Autostart and control from a phone

See [remote-access.md](remote-access.md).

## Configuration

`~/.aicrew/config.json` (created by setup) and environment variables (also read from an optional `.env` in the repository root, see `.env.example`; real environment variables win):

| Variable / key | Default | Meaning |
|---|---|---|
| `STUDIO_HOME` | `~/.aicrew` | database, project memory, artifacts, workspaces, config |
| `STUDIO_HOST` / `host` | `127.0.0.1` | control-plane bind address |
| `STUDIO_PORT` / `port` | `4317` | control-plane port |
| `STUDIO_SERVER_URL` / `serverUrl` | `http://127.0.0.1:4317` | where a worker finds the control plane |
| `STUDIO_ADMIN_TOKEN`, `STUDIO_WORKER_TOKEN` | generated | override the generated tokens |
| `STUDIO_WORKER_ID` / `workerId` | host name | worker identity |
| `STUDIO_MAX_CONCURRENT` / `maxConcurrentAgents` | 1 (≤ 8 GB RAM), 2 (≤ 16 GB), 3 (≤ 32 GB), 4 | parallel agent sessions per worker |
| `STUDIO_LIGHT_SLOTS` / `lightSlots` | 1 | extra slots (0-8) for light tasks (input triage, replans) on top of `maxConcurrentAgents`; 0 disables |
| `STUDIO_PROJECTS_DIR` / `projectsDir` | `~/aicrew-projects` | root for new projects, each in `<root>/<name>`; also editable in System → Studio settings |
| `STUDIO_WORKSPACES_DIR` / `workspacesDir` | `$STUDIO_HOME/workspaces` | studio worktrees (integration, tasks) on this worker |
| `STUDIO_NO_OPEN` | - | `1` = `studio:start` does not open the browser |
| `STUDIO_TLS_CERT`, `STUDIO_TLS_KEY` / `tls` | - | HTTPS for the control plane |
| `OLLAMA_HOST` / `ollama.host` | `http://127.0.0.1:11434` | Ollama endpoint (per worker; the environment variable wins) |
| `ollama.roleModels` | `{}` | Ollama model per role id, e.g. `{"documentation-engineer":"qwen2.5-coder:7b"}` |
| `providers.disabled` | `[]` | providers never used on this installation (projects cannot re-enable them) |
| `providers.order` | `[]` (= `claude-code, codex, opencode, ollama`) | default provider order for projects that kept the default preference |
| `providers.models` | `{}` | default model per provider, e.g. `{"codex":"gpt-5-codex"}`; empty = the CLI's own default |
| `plugins` | `[]` | extra provider/adapter modules |
| `LOG_LEVEL` | `info` | pino log level; `LOG_REQUESTS=1` logs every HTTP request |

**Projects and studio data always live outside the studio folder.** The AICrew Studio installation folder (this git repository) is reserved: the control plane and every worker refuse to start when `STUDIO_HOME`, the workspaces, data or artifacts folder is inside it or contains it. The projects root must not be inside the installation folder or a studio data folder, but it may contain them (for example `~/work` as the projects root with the studio cloned at `~/work/aicrew`). Each project folder (new, imported as an absolute or `~/` path, or `<projects root>/<name>`) must be neither inside nor contain the installation folder or a studio data folder: such a folder is rejected, and a default name that would collide with the studio folder is skipped (`aicrew-2` instead of `aicrew`). A worker re-checks the project folder against its own studio folders before it prepares the repository. Nothing you build can end up in the studio repository.

## Development

```bash
pnpm dev          # control plane + worker (restart on backend changes) + Vite dashboard with hot reload on :5173
pnpm typecheck
pnpm test         # unit + integration + e2e (no AI subscription needed: e2e uses scripted providers)
```

## Uninstall

Stop the studio, remove autostart if you [set it up](remote-access.md#3-autostart-on-macos), delete the repository and `~/.aicrew` (database, workspaces, artifacts). Nothing else is installed globally except Playwright's browser cache (`~/Library/Caches/ms-playwright` or `~/.cache/ms-playwright`).
