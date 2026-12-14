# Known issues and limitations

Honest list of what is limited, unverified or blocked. "Unverified" means implemented according to the tool's documentation but not executed against the real tool in this environment.

## Providers

| Item | State | Detail |
|---|---|---|
| Claude Code | verified | structured output, code mode, sandbox, restricted mode, auth check, rate-limit classification from real messages not observed (no limit was hit; classification is unit-tested on documented message formats) |
| Codex | verified | structured output (`--output-schema`), sandbox modes, login check; `exec resume` uses `-c sandbox_mode=…` because `resume` has no `--sandbox` flag |
| OpenCode | **unverified**, disabled by default | not installed on the development machine; adapter follows `opencode run --format json`; wrapped in the studio OS sandbox; enabled only with `STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1` because its credentials may be paid API keys |
| Ollama | **unverified** | not installed; adapter uses the documented `/api/tags` and `/api/chat` (`format` = JSON schema). Used only for light structured tasks, never for code editing |
| Usage / quota | by design | subscription CLIs do not expose remaining quota; the dashboard shows only observed facts (executions, durations, rate-limit events, cooldown until). No numbers are estimated or fabricated |
| Rate-limit reset time | partial | parsed when the CLI message contains it ("try again in 2 hours", epoch suffix); otherwise a conservative cooldown (5-30 min) is used |

## Project adapters

| Adapter | State |
|---|---|
| Generic, Node.js, React/Vite | verified with real projects (install, build, typecheck, tests, preview, Playwright screenshots) |
| Python | verified (venv/pip install, build, pytest) on a sample project |
| .NET | verified (restore, build, test) on a sample project |
| Blender | verified (headless script build + test) on a sample script |
| Unity | editor discovery verified (6000.3.29f1). Batch-mode compilation, EditMode/PlayMode tests and builds are implemented but **not executed** in automated tests (launching Unity takes minutes, needs a licence and the exact project editor version). A project whose Unity version is not installed is reported `blocked` |
| Unreal | **blocked** - Unreal Engine is not installed; only detection and the `blocked` path are tested |
| React Native / Expo | unit-level only (detection, commands); no simulator/emulator run was performed |

## Platform and security

- **Windows**: no supported command sandbox; commands run unsandboxed and are flagged `sandboxed: false`. The whole platform is untested.
- **Linux**: bubblewrap sandbox implemented (`bwrapArgs`) but tested only through unit-level argument generation, not on a Linux machine.
- **macOS Seatbelt** (`sandbox-exec`) is deprecated by Apple but still functional on macOS 26; verified by tests.
- Prompt-injection protection is defence in depth (untrusted wrapping + sandbox + policy), not a guarantee that an agent never *attempts* an injected instruction.
- The AI CLIs' own sandboxes are configured by the studio but implemented by the vendors.
- Claude Code runs its Bash commands through a snapshot of the operator's interactive shell configuration (aliases, functions, PATH) stored in its config directory. The studio passes an allow-list environment, but shell customisations still apply inside agent commands.
- **Codex can read files outside the workspace** (its sandbox restricts writes only; read restrictions are available only through enterprise-managed requirements, and macOS forbids nesting sandboxes). Mitigation: Codex agent commands run without network access. Residual risk: an agent could read a local secret into the model conversation. Claude Code sessions do deny these reads.
- Claude's read-deny list is computed when an agent session starts: files created later inside a protected folder that also contains the workspace (e.g. a new project under `STUDIO_HOME/workspaces`, a new file in `~/Desktop` when workspaces live there) stay readable for that session. Credential files outside the built-in list (`sensitivePaths()`) are not protected; extend the list for unusual tools.
- Codex residual channels: besides reading into the model conversation, a Codex agent could copy a readable local file into the worktree, which the studio would commit (and push with `gitRemote`). Disable Codex for projects with sensitive environments.
- Because Codex agent commands have no network, a Codex implementation task cannot install new dependencies itself; the worker installs them afterwards (validation), so the agent may not be able to run tests that need a just-added package.
- The dashboard keeps the admin token in browser storage; anyone with access to that browser profile can use the studio.

## MCP servers

- Only Claude Code sessions receive MCP servers. Codex supports MCP too, but its exec mode with the studio's sandbox flags is unverified, so Codex/OpenCode/Ollama tasks run without MCP tools.
- MCP tools are available in every agent mode (also analysis/review). A server with write capabilities (GitHub, databases) can therefore change external systems from any task; give it least-privilege credentials.
- MCP tools are offered in analysis/review tasks too, and a sandboxed stdio server can write to the task's workspace; a reviewer could therefore change files through such a server (the studio's own review verdict is still based on the committed diff of the implementation task).
- Remote (http/sse) servers are outside the studio's sandbox; their actions are bounded only by the credentials configured.
- Verified with a real Claude Code session and a test stdio server (tool call, secret delivery, sandbox denial of `~/.ssh`, agent unable to read the config file or `ps` environments). Popular third-party servers (GitHub, Postgres, ...) were not tested individually; servers that need folders outside the workspace need *Extra readable folders* or the sandbox turned off.
- OAuth remote servers (Expo, Figma, ...): verified that a headless agent session cannot complete the sign-in itself ("needs authentication"). Whether a one-time interactive sign-in with the identical definition (`claude --strict-mcp-config --mcp-config ...` → `/mcp`) is reused by later headless sessions is **unverified**.
- The Codex `config.toml` import reads a TOML subset (strings, arrays, inline tables, sub-tables, dotted `env.`/`http_headers.` keys); multi-line strings (`"""`) are not supported.
- claude.ai account connectors (Claude Docs, ...) are not available to agents (`--strict-mcp-config`).
- Grants to subfolders of other projects' folders are allowed when the admin types them explicitly (protected roots are "soft" for explicit grants); only the folders themselves are refused.
- In distributed mode each worker uses the `mcp.json` in its own studio home; the dashboard edits the control plane's copy.

## Distributed execution

- Multi-worker operation is verified with several worker processes on one machine (integration tests and a standalone run). A second physical machine was not available, so Scenario H over a real network is **unverified**.
- A project's workspace lives on its home worker. Other workers can take its tasks only when a git remote is configured (`gitRemote`); this synchronisation path is implemented but **unverified** against a real remote.
- The projects root and every other project's folder are hidden from agents and project commands (read-deny). Use a folder that holds projects only: SDKs or toolchains kept inside it (e.g. `~/dev/flutter` with root `~/dev`) become unreadable inside the sandbox and builds fail. Other repositories in the root are hidden from agents as well, which is intended.
- A `projectsDir` given in `config.json` / `STUDIO_PROJECTS_DIR` is not validated like the dashboard setting (studio home / workspaces overlap); imports (`--path`) are not checked for overlap with other projects' folders.
- The projects root (`projectsDir`) is resolved on the control plane, and the free-name check looks at the control plane's file system. On a remote home worker the same absolute path is created there; if it is not writable on that worker, bootstrap fails (set `homeWorkerId` or use the wizard's *Project folder* with a path valid on that worker).
- The control plane is a single process with one SQLite database (single writer). It is not highly available; restarts are safe (state is durable).

## Orchestration

- **Engine projects (Unity, Unreal, Blender): only the studio runs the tool.** The editor cannot start inside an AI agent's OS sandbox (read-only preference, licence and cache folders), and the sandbox is deliberately not widened. Code agents of these projects are told not to start the editor; after each turn the studio runs install, build, unit tests and, when defined, lint and e2e (e.g. Unity PlayMode) in its own command sandbox, and failures go back to the agent on the retry. Checks the agent could not run go into the report's `verificationPending` (a `verification.studio` event shows what the studio ran); `incomplete` means unfinished work and still fails the attempt. A retry that changes nothing still delivers the commits earlier attempts left on the task branch (previously failed as "no code changes").
- **Resume respects dependencies.** Resuming a blocked project re-queues blocked tasks as PENDING; they become READY only when their dependencies are done, and the scheduler never leases a task whose dependencies are unfinished (such a task is moved back to PENDING with a `task.waiting` event).
- **Rejected results are visible.** When an agent run succeeds but its result is rejected (no changes, incomplete items, invalid output, studio validation), the execution is marked failed with the class, the error and a fingerprint; the dashboard (Recent failures, execution timeline) and the next attempt's prompt show the reason, and the `task.retry` event includes its first line.
- Limits are deliberately conservative (`maxTasks` 24, 3 review cycles, 4 quality cycles in the standard workflow). Large projects may end BLOCKED with a precise blocker report rather than looping; raise limits (workflow `thorough` or settings) and **Resume**. The planner is told the `maxTasks` limit (the same full limit on a replan, because a replan replaces all unfinished tasks) and a plan above it is rejected; if planning still blocks on the limit, raise **Max tasks** in the project's Settings dialog, then **Resume** or **Replan**.
- **A replan replaces all unfinished work.** For a replan made after a plan already completed: running tasks it will replace are stopped as soon as the replan is requested (freeing worker slots for the planner); when the plan is applied, every other unfinished task (open, in review, in quality/acceptance or blocked, except set-up and planning tasks) is cancelled in the same transaction and the plan's tasks become the remaining work (`plan.replaced` events). **Kept** are COMPLETED tasks and work approved by review that is waiting for or in integration (status TESTING) together with its integrate/conflict tasks: its merge may already have happened, so it finishes normally and the planner is told to treat it as done. The kept list shown to the planner is frozen into the replan task (`keptTargets`, extended on a retry): those targets and every task working on them (re-review, repair, conflict, integrate) stay and may run during planning even if a merge conflict sends the target back to review; a kept target whose integration blocks stays BLOCKED. New tasks depending on a kept target wait until it is COMPLETED. The plan is rejected (planner retries with the error) if a key repeats within the plan, reuses a completed or kept task's key, or a task depends on itself or on an unfinished task the plan replaces; dependencies on keys that never existed are dropped with a `plan.dependency` warning. Keys of replaced tasks get a `-n` suffix so branches stay distinct. `cancelTaskKeys` is ignored. Quality/acceptance budgets restart from the current cycle (like a resume). While a planning task is live, only the planner and kept integrations of that project are leased (planning is exempt from the per-project parallel limit). If the replan ends BLOCKED or is cancelled, the project blocks with a reason; the work stopped at request time stays cancelled, so use **Replan** again (or Resume to retry a blocked replan). Work done by a replaced running task is discarded.
- Replanning after blocked work happens once automatically; afterwards the project blocks and waits for you.
- Only one plan applies per project: a **Replan** cancels every unfinished planning task (pending, retried, running or blocked; a running one is told to stop), and a planning result that is superseded, or a non-replan plan arriving after another plan already scheduled work, is ignored (`plan.superseded` event, no retry); a superseded planning task cannot be retried (HTTP 409). A Replan made before any plan completed is treated as the initial plan. Fixed: previously a retried original plan re-queued after a restart could add a second, duplicate task set next to the replan.
- Required capabilities are restricted to the worker vocabulary (`WORKER_CAPABILITIES` in `@aicrew/shared`). Agent-written values are normalised (exact token, alias such as `unity-editor`/`node`, or prose that starts with a known tool such as "Unity 6000.3 editor at ..."); anything else (shell, network access, documentation ...) is dropped and reported in a `capabilities.normalized` event. Hedged values ("Linux or macOS", "Docker (optional)") are dropped, operating systems are accepted only as exact tokens, and conflicting OS tokens are all dropped. Existing tasks are normalised at scheduling time, so projects stuck on prose capabilities become schedulable after a restart. A tool named only later in a sentence is ignored on purpose, so such a requirement is not enforced.
- Visual review quality depends on the provider's ability to read screenshot files.

## Process cleanup

- Background processes started by agents or project scripts (`nohup node server.js &`) are found through an environment tag (`AICREW_PROC_TAG`) and terminated when the execution ends. On macOS the environment of Apple platform binaries (e.g. `/bin/sleep`) is not readable, so such leftovers are not found; Node/Python/Vite/npm servers - the common case - are. Codex may not pass the tag to its commands, depending on its environment policy.

## Repository / process

- `pnpm setup` is a pnpm built-in command; use `pnpm run setup`.
- The `pnpm` command must be on PATH (`corepack enable` once, or prefix every command with `corepack`, e.g. `corepack pnpm studio:start`).
- `node:sqlite` is marked experimental by Node; warnings are suppressed via `--disable-warning=ExperimentalWarning`.
- No git commits were made in the studio repository itself, at the repository owner's request (the spec asks for incremental commits). The studio commits inside managed projects.
- `ProjectAdapter` methods take an `AdapterContext` argument (deviation from the argument-less signatures in the spec; see SPECIFICATION.md).
