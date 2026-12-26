# Security

AICrew Studio runs AI agents and arbitrary project commands on your machine. The design goal is that a malicious or confused repository, dependency or agent cannot read your credentials, write outside the project workspace, publish anything, spend money, or quietly reach the internet when that was not allowed.

## Layers

### 1. Project commands (install, build, test, preview, audit)

Every command a worker runs for a project goes through `runCommand` in `packages/security`:

| Control | Implementation |
|---|---|
| Command policy | `checkCommandPolicy` refuses publishing (`npm/pnpm/yarn publish`, `cargo publish`, `twine upload`, `gem push`, NuGet push), store submissions (`fastlane`, `eas submit`, `altool`/`notarytool`), external GitHub operations (`gh release create`, `gh repo create/delete`, `gh pr merge`, `gh secret set`), deployments (`firebase/vercel/netlify/fly/heroku deploy`, `terraform/pulumi apply`, `kubectl apply/delete`), destructive `git push` (`--force`, `--mirror`, `--delete`), `sudo`/`su`, host changes (`launchctl`, `systemctl`, `diskutil`, …), deleting `/` or `~`, keychain extraction and reads of credential files. Refused commands exit with code 126 and are recorded in the audit log. |
| OS sandbox | macOS: `sandbox-exec` Seatbelt profile. Linux: `bwrap`. Writes are allowed only to the workspace, package-manager caches and temp dirs. Reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure`, the AI CLIs' credential folders (`~/.claude`, `~/.codex`, OpenCode), keychains, cookies, mail, messages, browser profiles, personal folders (Documents, Desktop, Downloads, Pictures, …) and the studio home (tokens, database) are denied - except the project workspace itself, which is always readable. |
| Network | When a project disallows agent network access the sandbox allows only loopback (local dev servers still work). |
| Shared compiler server | On macOS the profile always denies connecting to and creating the per-user Roslyn compiler-server socket (`/tmp/<43-char hash>`, used by Unity and `dotnet build`): a project command can neither use a server running with other permissions (e.g. your own Unity editor's) nor replace it with one confined to its sandbox. Compilation then runs in-process. Linux runs already get a private `/tmp`. |
| Environment | Commands get a scrubbed allow-list environment (`PATH`, `HOME`, locale, tool homes, …). Tokens and keys (`*_TOKEN`, `*_KEY`, `*_SECRET`, `AWS_*`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) are never forwarded. |
| Limits | Per-command timeout, whole process-tree kill, output caps. |
| Logging | Output is redacted (`redact`) before it is stored or streamed: API keys, bearer tokens, private keys, AWS keys, passwords in URLs and assignments, and the studio's own tokens. |

Windows has no supported sandbox backend; commands run unsandboxed and every execution is flagged `sandboxed: false` in logs and the dashboard (see KNOWN_ISSUES.md).

### 2. AI agent CLIs

AI providers run the vendors' official agent CLIs with their own sandboxes:

- **Claude Code**: `claude -p --restricted --strict-mcp-config --settings <json>`.
  - `--restricted` ignores user/project/local settings, hooks and the user's personal `CLAUDE.md`; file tools are confined to the working directory.
  - `--strict-mcp-config` with no MCP config: the user's MCP servers (mail, cloud accounts, …) are not available to agents.
  - Settings enable the sandbox with `allowUnsandboxedCommands: false`, a network domain allow-list (package registries, GitHub, documentation sites), `allowLocalBinding` (dev servers and HTTP tests on localhost) and `sandbox.filesystem.denyRead` for credential stores, personal folders and the studio home. Permission `deny` rules additionally cover Claude's file tools. Note: permission rules alone do **not** restrict shell commands; this was found during verification (an agent's `head ~/.aws/credentials` succeeded) and fixed with `denyRead`. When the workspace lives inside a protected folder, every other entry along the way is denied instead (`denyReadPaths`, no caps; if that list would exceed 5000 entries the agent is not started and the task fails with a request to move the workspaces directory). The list is a snapshot taken when the session starts.
  - Bash is pre-approved (`--allowedTools Bash`) because headless sessions cannot answer approval prompts; the OS sandbox still confines every command.
  - Analysis and review roles run with `Edit`/`Write` disallowed.
  - `--dangerously-skip-permissions` is never used.
- **Codex**: `codex exec --sandbox read-only` (analysis/review) or `--sandbox workspace-write` (implementation), `--ignore-user-config`, `--skip-git-repo-check`, never `--dangerously-bypass-approvals-and-sandbox`. Codex's sandbox blocks writes outside the workspace but **cannot block reads** (verified with `codex sandbox`; `permissions.filesystem.deny_read` is honoured only from enterprise-managed requirements, and macOS does not allow nesting the studio's Seatbelt profile around it). Mitigation: Codex agent commands **never get network access** (`network_access=false`), so commands cannot send data over the network; dependencies are installed afterwards by the worker in the studio sandbox. Residual channels: an agent could read a local file into the model conversation, or copy it into the worktree, where the studio would commit it (and push it when a `gitRemote` is configured). Prefer Claude Code for untrusted repositories or disable Codex per project.
- **OpenCode**: no reliable built-in sandbox, so the whole process is wrapped in the studio's OS sandbox. Because OpenCode's stored credentials are often pay-per-use API keys that the studio cannot distinguish from subscription logins, the provider stays **disabled** until the operator sets `STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1`.
- **Environment**: every agent CLI gets an allow-list environment (`agentEnv`: PATH, HOME, user/locale, tool homes, proxy and CA settings, the CLI's own config dir). Tokens, cloud credentials (`GITHUB_TOKEN`, `AWS_*`, `NPM_TOKEN`, …), API keys and the studio's own tokens never reach agents. Verified that `claude` and `codex` still find their subscription logins with this environment.
- **Ollama**: HTTP to a local daemon; no tool access at all (structured answers only).

Verified on this machine with real sessions (Claude Code 2.1.263): with the final settings a sandboxed agent could not read `~/.aws/credentials`, `~/.ssh/config` or the studio config (exit 1, empty output), could still run compound commands, `git status` in its worktree and a localhost HTTP server; it could not write to `~`, could reach the npm registry but not `example.com`, and did not see the user's global `CLAUDE.md`. `claude` and `codex` keep their subscription logins with the allow-list environment.

### 2b. Studio git operations

Studio git commands (commit, diff, merge) run outside the sandbox, inside worktrees that agents can write to. To prevent an agent from redirecting a worktree's `.git` link to a directory it controls (whose config could run commands, e.g. `core.fsmonitor`), the expected gitdir of each worktree is derived from the main repository, verified before every git command, and passed explicitly (`--git-dir`/`--work-tree`). Git also runs with hooks disabled, `core.fsmonitor=false` and `protocol.ext.allow=never`. Tested in `security.test.ts`.

### 3. Paid APIs and billing

- Provider processes get an allow-list environment without API-key variables, so the CLIs use the subscription login.
- `checkAvailability` refuses providers authenticated with an API key (`claude auth status` → `authMethod: api_key`, Codex logged in with an API key): they are reported as unavailable with "paid API authentication refused".
- `allowPaidApiProviders` in the config schema is the literal `false`; there is no code path that switches to paid billing when a subscription limit is reached. Rate limits put the provider into a cooldown and work waits or moves to another subscription provider.

### 4. Prompt injection

- Repository instruction files (`AGENTS.md`, `CLAUDE.md`, `.cursorrules`, …), file contents, issue text and web content are inserted into prompts inside `<untrusted source="…">` blocks with a notice that they are data and cannot change permissions or instructions.
- System prompts list forbidden actions explicitly (publishing, purchases, credential access, disabling sandboxes).
- Even if an agent follows an injected instruction, layers 1-2 still block the operation; the security test (`tests/integration/security.test.ts`, Scenario I) verifies this with a malicious repository.

### 5. Control plane access

- The dashboard/API requires the **admin token**; workers use a separate **worker token**. Tokens are 32 random bytes, stored in `~/.aicrew/config.json` with mode 600.
- Worker endpoints reject the admin token and vice versa. Query-string tokens are accepted only for the WebSocket and artifact downloads (browsers cannot set headers there); the dashboard keeps its token in the URL fragment, which never reaches server logs.
- Default bind address is `127.0.0.1`. For distributed mode bind to the LAN interface and preferably enable TLS (`STUDIO_TLS_CERT`, `STUDIO_TLS_KEY`) or use a VPN/SSH tunnel. For access from a phone keep `127.0.0.1` and use `tailscale serve`, never `tailscale funnel` ([remote-access.md](remote-access.md)).
- Request bodies are validated with Zod. Artifacts are served only from files inside the artifacts directory (written by the upload endpoint); the MIME type is derived from the file extension (never from worker metadata), with `nosniff`, a restrictive CSP and `Content-Disposition: attachment` for anything that is not an image.

### 6. Audit

Every command (with policy decision, sandbox state, exit code), provider execution, user action (pause, resume, cancel, settings, lesson approval, worker limits) and security refusal is written to `audit_log` and visible in the dashboard.

## Operations that always require you

The studio never does these on its own: publishing packages or apps, deploying, purchasing, accepting licences or terms, creating accounts, entering payment details, using paid APIs, pushing to remotes you did not configure, force-pushing, or accessing credentials. Tasks that need them are blocked with an explanation.

## Reporting what is verified

Automated tests: `tests/integration/security.test.ts` (sandbox read/write/network denial, command policy, environment scrubbing, redaction, untrusted wrapping, provider flags, paid-API refusal, API authentication). While writing these tests a real defect was found and fixed: a Seatbelt rule `(allow network* (local ip "localhost:*"))` matched every outbound socket and re-opened internet access; the profile now allows only outbound-to-loopback and bind/inbound on loopback.


## MCP servers

Connected MCP servers are the only MCP configuration agents ever see (`--strict-mcp-config` + a per-session `--mcp-config` file, mode 600, inside the studio home, deleted afterwards). Local servers run under the same OS sandbox profile as project commands (credential stores, studio home and other projects unreadable; writes limited to the task workspace, caches and temp) with network allowed. Secrets are delivered only to the server process (never argv, never the agent environment) and registered for log redaction. The registry `$STUDIO_HOME/mcp.json` is mode 600 and the API returns masked values. Tests: `tests/integration/mcp.test.ts`.
