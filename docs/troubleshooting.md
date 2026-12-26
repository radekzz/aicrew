# Troubleshooting

Start with `pnpm doctor`: it checks Node, git, the command sandbox, every AI provider (installed, logged in, auth method) and the worker's detected capabilities.

| Symptom | Cause | Fix |
|---|---|---|
| `pnpm setup` prints pnpm's own help / modifies your shell profile | `pnpm setup` is a pnpm built-in | use `pnpm run setup` |
| Dashboard shows "unauthorized" | token missing or regenerated | open the URL printed by `pnpm studio:start` (it contains `#token=…`) |
| Provider `claude-code: unavailable - not logged in` | Claude Code has no subscription login on this worker | run `claude`, then `/login` |
| Provider unavailable: "paid API authentication refused" | the CLI is logged in with an API key | log in with the subscription account (`claude /login`, `codex login`) - the studio never uses paid APIs |
| Tasks stay READY, nothing runs | no worker online, no compatible provider, provider in cooldown, worker limit 0, battery < 20 %, free disk < 2 GB, low memory, outside the worker's schedule, or a required capability (e.g. `unity`) missing | Workers and Providers pages show the reason; the task's "waiting reason" is in the project timeline |
| Provider shows a cooldown | subscription usage limit reached | wait for the reset; work continues on another provider if one is available |
| Gate `blocked` | a required tool is missing on all workers (browser, engine, SDK) | install it on a worker (`pnpm run setup` installs the Playwright browser) and **Resume** the project |
| Gate `not_executed` | e.g. the project has no tests for a required gate | the studio creates repair tasks to add them; if limits are exhausted the project is BLOCKED with a report |
| Project BLOCKED | a limit was reached or something needs you (credentials, licence, external service) | read the blocker report in Overview; fix the cause, then **Resume** (resets cycle counters and retries) |
| Worker shows "offline" | worker process stopped or network issue | restart `pnpm worker:start`; leases of a lost worker expire and tasks are re-queued automatically |
| Visual checks fail with "browser not installed" | Playwright browser missing or wrong revision | `node packages/agent-runtime/node_modules/playwright-core/cli.js install chromium-headless-shell` |
| Commands fail with "Operation not permitted" | the sandbox denied a write/read outside the workspace | expected for credentials and personal folders; for a legitimate tool cache add the directory to `cacheDirs()` in `packages/security/src/sandbox.ts` |
| `ExperimentalWarning: SQLite` | Node marks `node:sqlite` as experimental | harmless; scripts pass `--disable-warning=ExperimentalWarning` |
| Phone cannot reach the dashboard, autostart does not work | see the table in [remote-access.md](remote-access.md#problems) | |
| Port 4317 in use | another studio instance | `STUDIO_PORT=4400 pnpm studio:start` |

## Logs and state

- Control plane / worker logs: stdout (pino JSON). `LOG_LEVEL=debug` for more, `LOG_REQUESTS=1` for every HTTP request.
- Agent session logs: dashboard → Executions (stored in SQLite, redacted).
- Database: `$STUDIO_HOME/studio.db` (SQLite, WAL). It is safe to stop the studio at any time; on start it recovers running work (`studio.recovered` event).
- Undelivered completions of a worker that lost the connection are kept in `$STUDIO_WORKSPACES_DIR/.pending-completions/` and re-sent on reconnect.

## Reset

Stop the studio and delete `$STUDIO_HOME` (default `~/.aicrew`) to start from scratch. This deletes all projects and workspaces.
