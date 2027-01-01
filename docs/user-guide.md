# User guide

## 1. Start a project

Run `pnpm studio:start` - one command starts the control plane, a local worker and the dashboard, rebuilds the dashboard when its sources changed and opens it in your browser (already running? it just opens the browser; `--no-open` / `STUDIO_NO_OPEN=1` disables opening). Stop it with Ctrl+C.

**Where projects are created:** every new project gets its own folder `<projects root>/<project-name>` with its git repository (a free name such as `shop-2` is picked when the folder exists). The projects root defaults to `~/aicrew-projects`; change it in **System → Studio settings** (saved to `config.json` as `projectsDir`, or set `STUDIO_PROJECTS_DIR`). The wizard's *Project folder* field / CLI `--dir` overrides it for one project. Studio internals (integration and task worktrees) stay in `$STUDIO_HOME/workspaces/<project-id>/`. Projects always live outside the AICrew Studio folder: a project folder or an imported folder (absolute or `~/` path) inside or containing the studio installation folder or `$STUDIO_HOME` (incl. its workspaces, data and artifacts folders) is rejected. The projects root itself may contain the studio folder (e.g. `~/work` with the studio at `~/work/aicrew`); a project name that would land on the studio folder gets the next free name.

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
2. **Architecture** - the architect picks the stack, defines install/build/test/preview commands and checks feasibility on the available workers (e.g. Unity installed?). For Unity, Unreal and Blender projects the agents never start the editor themselves (it cannot run in their sandbox): the studio runs the build, tests, lint and e2e after every agent turn and sends failures back to the agent. Unity runs (compile check, build, EditMode and PlayMode/e2e tests, which start the editor and often the game) are serialized per worker: however many tasks run in parallel, only one Unity editor or game runs at a time and the others wait in order (the wait does not count toward their timeouts).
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
| Project → Overview | Status, phase timeline, active work, blockers, controls (pause, resume, cancel, replan, add input); **Inputs** list with each input's status, triage decision, summary, resulting tasks (click to open the task) and the question when it needs your decision |
| Project → Tasks | Task board by status and the dependency graph (DAG); retry or cancel tasks |
| Project → Agents / Executions | Live agent activity, provider and model used, streaming logs (terminal view), durations |
| Project → Quality | Gate table with evidence and command output, findings, acceptance criteria, screenshots |
| Project → Memory / Docs | Requirements, architecture, decisions, known issues, final report, retrospective |
| Project → Settings | Change providers, parallelism, max tasks, delivery approval and **constraints** (shown to every agent) while the project runs |
| Workers | Capabilities, CPU/memory/disk/battery, providers per worker, running tasks; change worker concurrency limits (**max**) and **light** slots |
| Providers | Installed / signed in / available per worker with detection time, Re-detect, how to connect each provider, optional provider settings, cooldowns after rate limits, success statistics |
| Agents & skills | Create, edit, duplicate, customize, reset and delete roles and skills; lessons proposed by retrospectives (accept/reject) |
| System | Control-plane memory and CPU, database size, sandbox status, audit log |

The dashboard updates live over a WebSocket. It also works on phones and tablets; [remote-access.md](remote-access.md) explains how to open it from a phone.

## 4. Controls

- **Pause / Resume** - pausing stops leasing new tasks; running agent sessions finish. Resuming a BLOCKED project resets its cycle counters and retries blocked tasks.
- **Cancel** - cancels all open tasks and running executions.
- **Replan** - asks the planner for a new plan of all remaining work (e.g. after you changed requirements or settings). When the new plan is applied, every unfinished task is cancelled (running agents are stopped) and replaced by the new tasks; completed tasks are kept and their keys cannot be reused, and work already approved by review that is being merged also finishes normally. Running tasks that will be replaced are stopped as soon as you request the replan; if the replan then fails or is cancelled, the project blocks with a reason and you can replan again. While planning runs, no other task of the project starts (except the integration of approved work).
- **Add input** - give the crew new requirements, changes or answers without cancelling work: a text (up to 20 000 characters) and optional attachments: images (PNG, JPEG, WebP, GIF; at most 10, 5 MiB each and 15 MiB together), picked as files or pasted into the dialog with Cmd+V / Ctrl+V, and text files (Markdown, text, JSON, CSV, YAML, XML, source code; at most 256 KiB each and 1 MiB together). Other binary files are rejected. Agents get the images as files they can look at, and can copy them into the project. The input is saved to the project memory at once (`requirements.md` gets a "User input N (date)" section, attachments are stored under `inputs/input-N/`, `inputs.md` keeps the log) and every agent started afterwards sees it in its prompt (newest inputs first). A planning agent (task `input-N-triage`) then decides: **add tasks** (next to the existing ones; nothing is cancelled), **update acceptance criteria** (project criteria and criteria of tasks that are not completed or running), **replan** (the Replan below, with your input as reason), **no change**, or **needs your decision** (a question shown in the Inputs list; answer it by adding another input, which supersedes the open one). Inputs are triaged one at a time in order and never while a plan is being made; inputs added before the first plan, or while a (re)plan has not started yet, are taken into account by that plan ("included in plan"). Added tasks must fit `maxTasks` together with the unfinished planned tasks; otherwise the input fails with a message: raise **Max tasks** in Settings and add the input again. A completed project, or one waiting for delivery approval, is reopened: verification and delivery tasks that have not started are cancelled (a delivery already running finishes and is recorded, but is never retried if it fails), new work runs, quality and acceptance run again and the next delivery needs a new approval. While an input's question is unanswered, the project does not start verification, cannot be completed and **Approve delivery** is refused (HTTP 409). A (re)plan that saw an open question settles it ("included in plan"). Project acceptance criteria you set in the settings (`UAC*`) are never changed by a triage. Attachment names are adjusted to the allowed characters before upload (e.g. diacritics removed); the dialog shows the final name. A paused project stores the input and triages it after Resume; a blocked project is resumed (like Resume); a cancelled project rejects inputs.
- **Approve delivery** - shown when the project's setting *Approve delivery before main changes* (`deliveryRequiresApproval`, wizard and Settings dialog) is on and delivery is ready: until you approve, the finished work stays on `studio/integration` and `main` is unchanged. The analysis switches this on by itself when the assignment says e.g. "don't commit until I say". The studio's own commits on `studio/*` branches are always allowed: they are its working mechanics, not your history.
- **Task priority** - implement and docs tasks have a priority from 1 to 100 (higher starts first when several tasks are ready; dependencies and the critical path order the rest): 80 = do first or requested by you, 50 = normal, 20 = nice-to-have. The planner chooses it; values outside the range are clamped. Tasks added for one of your inputs are never scheduled behind earlier planned work: they get at least 80 and at least the highest priority of the unfinished planned tasks, and unfinished tasks they depend on are raised to the same value. Change the priority of an unfinished implement/docs task in the task drawer (**Priority**, Save) or with `PATCH /api/tasks/:id` `{"priority": 90}` (clamped to 1-100, recorded in the audit log; completed or cancelled tasks and system tasks such as reviews, integrations or set-up are refused with HTTP 409). Its review, repair and integration that have not started yet (also blocked ones) move along with it. A request that changes acceptance criteria and priority together is applied completely or not at all.
- **Needs your decision** - when an agent cannot resolve something without you (e.g. contradicting requirements), the task blocks with the question instead of retrying. Adjust the task's acceptance criteria (`PATCH /api/tasks/:id`) or the requirements, then Resume. For a question asked by an input triage, answer with **Add input**.
- **Retry task / Cancel task** - per task.
- **Worker limit** - lower or raise how many agents a worker runs in parallel (**max** on the Workers page; 0 pauses the worker).
- **Light slots** - extra slots per worker (default 1, **light** on the Workers page, `lightSlots` in `config.json`, `STUDIO_LIGHT_SLOTS`) for short tasks that only read the project and answer in a structured form: the triage of a user input (`input-N-triage`) and a replan. They run on top of the worker limit, so an input gets a reaction within seconds even while long builds or test runs (e.g. Unity) occupy every normal slot. Light tasks are also started before other work when a normal slot is free; a project has at most one triage and one plan at a time, so other work is never starved. Code, review, integration, quality and other heavy tasks never use a light slot; the first planning of a project (also a replan requested before any plan was applied) is heavy too. While only the light slot is free, a worker checks for light tasks every 3 seconds. They do not wait for, or count toward, the project's **Max parallel tasks**. Set light slots to 0 to switch this off. Provider cooldowns (rate limits) and the worker's admission rules (battery, disk, memory, schedule) apply to light tasks as well.

CLI equivalents: `pnpm studio project list|status ID|pause ID|resume ID|cancel ID|start ID`, `pnpm studio project input ID --text "..." [--file PATH]...` (each `--file` is attached as an image or a text file, by its extension) and `pnpm studio project inputs ID`. API: `POST /api/projects/:id/inputs` `{text, attachments?: [{name, content, encoding?: "utf8" | "base64"}]}` (images need `base64`), `GET /api/projects/:id/inputs`.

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

## 5c. Roles and skills

**Agents & skills** lists the built-in roles (`agents/*.md`) and skills (`skills/<id>/SKILL.md`) of the repository together with your own. Badges show the source: *built-in*, *custom* (yours) or *customized* (a built-in you changed).

- **New role / New skill** creates your own entry; **Duplicate** starts from an existing one.
- **Edit** on a built-in creates a customized copy with the same id that replaces it from the next task; **Reset** deletes your copy and the built-in applies again. Built-ins cannot be deleted; your own entries can.
- A role has the form fields of its front matter (name, category, responsibilities, skills, allowed tools, required capabilities, preferred providers, complexity, retry policy) and its instructions as markdown. A skill has a description, triggers, adapters, roles and a markdown body. Invalid input is rejected with the reason.
- Your entries are stored in `$STUDIO_HOME/catalog/agents/<id>.md` and `$STUDIO_HOME/catalog/skills/<id>/SKILL.md` (files mode 600, folders 700), never in the repository, so a `git pull` neither overwrites nor conflicts with them. Ids are lower-case letters, digits and `-`. The agents' output contract is fixed by the studio and does not depend on the role text.
- Changes apply to tasks started afterwards; running tasks keep what they started with.

## 6. Providers and subscriptions

Providers are **detected automatically**: every worker checks which CLIs are installed and signed in when it starts, every 3 minutes, and when you press **Re-detect** on the Providers page (all workers or one; the result arrives with the worker's next heartbeat, within about 10 seconds). Every available provider is used without configuration. The Providers page shows per worker how many providers are installed, signed in and available, and when they were last detected; the *Connect your providers* card lists the install and sign-in commands to run yourself on the worker machine (the studio never runs a login or touches credentials). Until at least one provider is available on an online worker, every dashboard page shows a banner pointing there.

*Provider settings (optional)* on the same page are overrides for this installation, stored in `config.json`:
- **Enabled** switch: a disabled provider is never used, whatever a project prefers.
- **Order**: the default order for projects that kept the default provider preference; a project with its own order in its settings keeps it.
- **Default model** per provider: passed to the CLI as a separate `--model`/`-m` argument; empty = the CLI's own default. A project's `modelOverrides` for a role or task type still wins. Model ids may contain only letters, digits and `. _ : / @ + -`.
- **Ollama host** and **Ollama model per role**. The host is used by workers that read this `config.json` (the local worker; remote workers use their own), picked up on the next re-detect; `OLLAMA_HOST` in a worker's environment wins.

### Subscriptions and limits

The studio uses your Claude and ChatGPT subscriptions through the official CLIs. When a provider reports a usage limit, it is put into a cooldown (until the reported reset time when known) and work continues on another provider or waits. Paid API keys are never used. To save quota use the `prototype` workflow, lower `maxTasks`, or install Ollama: light structured tasks (e.g. documentation summaries) are then routed to a local model automatically; `modelOverrides` picks the model per role or task type (`{"documentation-engineer":"ollama:qwen2.5-coder:7b"}`, `{"review":"codex:gpt-5-codex"}`), applied when that provider is selected.

## 7. Lessons

Retrospectives propose lessons (what worked, recurring failures, prompt or workflow improvements). They are **not applied automatically**: review them under Agents & skills and accept or reject them.
