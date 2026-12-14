# User guide

## 1. Start a project

Run `pnpm studio:start` - one command starts the control plane, a local worker and the dashboard, rebuilds the dashboard when its sources changed and opens it in your browser (already running? it just opens the browser; `--no-open` / `STUDIO_NO_OPEN=1` disables opening). Stop it with Ctrl+C.

**Where projects are created:** every new project gets its own folder `<projects root>/<project-name>` with its git repository (a free name such as `shop-2` is picked when the folder exists). The projects root defaults to `~/aicrew-projects`; change it in **System → Studio settings** (saved to `config.json` as `projectsDir`, or set `STUDIO_PROJECTS_DIR`). The wizard's *Project folder* field / CLI `--dir` overrides it for one project. Studio internals (integration and task worktrees) stay in `$STUDIO_HOME/workspaces/<project-id>/`.

Click **New project**, or use the CLI:

```bash
pnpm studio project create --name "Taskboard" \
  --assignment "Create a responsive task management application with authentication, projects, Kanban boards, filtering and persistent storage."
```

Options:

| Option | Meaning |
|---|---|
| assignment (text or `--file brief.md`) | What to build. Plain language is enough; constraints and acceptance criteria are welcome but optional. |
| `--path DIR` | Import an existing local project. The studio works on a **copy**; your directory is never modified. |
| `--repo URL` | Clone an existing repository. |
| `--dir NEW_FOLDER` | New projects only: absolute folder for the repository instead of `<projects root>/<name>`. Must not exist or be empty. |
| `--workflow` | `standard` (default), `prototype` (cheaper), `thorough` (production), `game` (Unity/Unreal, sequential). See `workflows/`. |
| `--settings JSON` | Any `ProjectSettings` field: `preferredTechnologies`, `targetPlatforms`, `constraints`, `acceptanceCriteria`, `providerPreferences`, `disabledProviders`, `maxParallelTasks`, `autonomy` limits, `commands` (install/build/test/lint/preview overrides), `homeWorkerId`, `gitRemote`, `modelOverrides`. |
| references | In the wizard you can attach text files and images (designs, specs). |

Once created, the studio works on its own. It does not ask routine questions: it records assumptions as decisions (`decisions/ADR-*.md`) and continues.

## 2. What happens

1. **Requirements** - the business analyst writes requirements and measurable acceptance criteria.
2. **Architecture** - the architect picks the stack, defines install/build/test/preview commands and checks feasibility on the available workers (e.g. Unity installed?). For Unity, Unreal and Blender projects the agents never start the editor themselves (it cannot run in their sandbox): the studio runs the build, tests, lint and e2e after every agent turn and sends failures back to the agent.
3. **Planning** - a task DAG with dependencies, roles and complexity.
4. **Implementation** - tasks run in parallel (per worker limits) in separate git worktrees. Every change is reviewed by an independent reviewer (another provider when available), repaired if needed and merged into `studio/integration`.
5. **Quality** - the worker installs, builds and runs tests, launches the app, takes screenshots in three viewports, checks console errors, failed requests, basic accessibility and load performance, audits dependencies and documentation. Security and visual reviewers inspect the evidence. Failed gates become repair tasks.
6. **Acceptance** - each acceptance criterion is checked against evidence. Unmet criteria become repair tasks.
7. **Delivery** - `main` is updated (new repositories), the final report, project state and a retrospective are written.

Every loop has a limit; when it is reached the task or project becomes **BLOCKED** with a blocker report explaining what failed, what was tried and what is needed from you.

## 3. Dashboard

| Area | What you can do |
|---|---|
| Projects | Overview of all projects with phase, progress, active agents, blockers; create projects (wizard) |
| Project → Overview | Status, phase timeline, active work, blockers, controls (pause, resume, cancel, replan) |
| Project → Tasks | Task board by status and the dependency graph (DAG); retry or cancel tasks |
| Project → Agents / Executions | Live agent activity, provider and model used, streaming logs (terminal view), durations |
| Project → Quality | Gate table with evidence and command output, findings, acceptance criteria, screenshots |
| Project → Memory / Docs | Requirements, architecture, decisions, known issues, final report, retrospective |
| Project → Settings | Change autonomy limits, parallelism, providers, commands while the project runs |
| Workers | Capabilities, CPU/memory/disk/battery, providers per worker, running tasks; change worker concurrency limits |
| Providers | Availability and login state per worker, cooldowns after rate limits, success statistics |
| Agents & skills | Available roles and skills; lessons proposed by retrospectives (accept/reject) |
| System | Control-plane memory and CPU, database size, sandbox status, audit log |

The dashboard updates live over a WebSocket.

## 4. Controls

- **Pause / Resume** - pausing stops leasing new tasks; running agent sessions finish. Resuming a BLOCKED project resets its cycle counters and retries blocked tasks.
- **Cancel** - cancels all open tasks and running executions.
- **Replan** - asks the planner for a new plan of all remaining work (e.g. after you changed requirements or settings). When the new plan is applied, every unfinished task is cancelled (running agents are stopped) and replaced by the new tasks; completed tasks are kept and their keys cannot be reused, and work already approved by review that is being merged also finishes normally. Running tasks that will be replaced are stopped as soon as you request the replan; if the replan then fails or is cancelled, the project blocks with a reason and you can replan again. While planning runs, no other task of the project starts (except the integration of approved work).
- **Retry task / Cancel task** - per task.
- **Worker limit** - lower or raise how many agents a worker runs in parallel.

CLI equivalents: `pnpm studio project list|status ID|pause ID|resume ID|cancel ID|start ID`.

## 5. Results

- Repository: new projects in `<projects root>/<project-name>` (shown on the project page; projects created before the projects root existed: `$STUDIO_HOME/workspaces/<project-id>/repo`), on the project's home worker. During the run the work is on branch `studio/integration` (`git log studio/integration`); `main` is fast-forwarded at delivery, so the folder's files show the result once the project completes. New projects end with `main` containing the delivered work; `studio/integration` (checked out in `.../<project-id>/integration`) and `studio/task/*` branches show the history. Nothing is pushed anywhere unless you configured a remote.
- Reports: dashboard **Docs** tab, `GET /api/projects/:id/report`, or `$STUDIO_HOME/projects/<id>/project-memory/` (`final-report.md`, `retrospective.md`, `project-state.json`, ADRs).
- Export: `GET /api/projects/:id/export` (JSON with tasks, executions, gates, findings, memory).

## 5b. MCP servers (tools for agents)

Dashboard → **MCP servers** → **Add server**:
- *Local command* (stdio), e.g. command `npx`, arguments `-y` and `@modelcontextprotocol/server-github` (one per line), environment `GITHUB_PERSONAL_ACCESS_TOKEN=…`;
- *HTTP* / *SSE* for remote servers (URL + headers such as `Authorization: Bearer …`).

**Import from VS Code…** lists servers already configured in VS Code / VS Code Insiders (`mcp.json`, `settings.json`), Cursor, Claude Code (`~/.claude.json`, user and per-project), Claude Desktop and Codex (`config.toml`); identical ones are listed once. Only the MCP sections are read; secrets are copied into the studio registry and never shown. VS Code `${input:…}` values cannot be imported and are marked "fill in". Remote servers without a token (e.g. Expo, Figma) use OAuth: the agents run headless and cannot sign in themselves, so the card shows a one-time sign-in command (`claude --strict-mcp-config --mcp-config '…'`, then `/mcp` → Authenticate) - or use an API token header if the service offers one. claude.ai account connectors (e.g. Claude Docs) are not MCP configuration on this machine and cannot be used by the agents.

A new server starts **disconnected**. Click **Test** (starts the server exactly as an agent would get it and lists its tools), then flip the **Connect** switch. Connected servers are offered to every project's Claude Code agents from their next task; flip it off to disconnect. In the new-project wizard (Execution step) you can unselect connected servers a project must not use (`settings.mcpServers`: omitted = all connected, `[]` = none).

How it is protected:
- Definitions and secrets live in `$STUDIO_HOME/mcp.json` (mode 600); the dashboard only ever shows masked values. Agents cannot read the studio home.
- Claude Code runs with `--strict-mcp-config` and only the connected servers in `--mcp-config` (a mode-600 file in the studio home, deleted after the session); your own Claude MCP configuration is never loaded.
- Local servers run in the OS sandbox by default: no access to credentials (`~/.ssh`, `~/.aws`, …), the studio home or other projects; writes only to the task's workspace, caches and temp; network allowed. The folder of the server program (absolute paths in command/arguments) and *Extra readable folders* are readable. Turn the sandbox off only for a server you fully trust.
- Secrets reach only the server process, never the agent's environment or command lines, and are redacted from logs.
- Only Claude Code agents get MCP tools (routing prefers Claude Code for projects with connected servers); Codex/OpenCode/Ollama tasks run without them.
- MCP tools act with the rights of the token you give them (e.g. a GitHub token can push or open issues even from a review task). Use least-privilege tokens.

## 6. Subscriptions and limits

The studio uses your Claude and ChatGPT subscriptions through the official CLIs. When a provider reports a usage limit, it is put into a cooldown (until the reported reset time when known) and work continues on another provider or waits. Paid API keys are never used. To save quota use the `prototype` workflow, lower `maxTasks`, or install Ollama: light structured tasks (e.g. documentation summaries) are then routed to a local model automatically; `modelOverrides` picks the model per role or task type (`{"documentation-engineer":"ollama:qwen2.5-coder:7b"}`, `{"review":"codex:gpt-5-codex"}`), applied when that provider is selected.

## 7. Lessons

Retrospectives propose lessons (what worked, recurring failures, prompt or workflow improvements). They are **not applied automatically**: review them under Agents & skills and accept or reject them.
