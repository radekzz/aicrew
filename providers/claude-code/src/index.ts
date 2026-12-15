import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyProviderError,
  runWithFreshSessionFallback,
  RESUME_FAILURE_MAX_MS,
  commandVersion,
  DEFAULT_ALLOWED_DOMAINS,
  JsonLineParser,
  spawnCli,
  type SpawnedCli,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AIProvider,
  type ProviderAvailability,
  type ProviderCapabilities,
  type ProviderUsage,
} from "@aicrew/provider-sdk";
import { agentEnv, denyReadPaths, mcpLaunch, sensitivePaths, workspaceKeepPaths } from "@aicrew/security";
import { CLAUDE_RESUME_NOT_FOUND, newToken, redact, safeJsonParse, studioHome, type McpServer } from "@aicrew/shared";
import type { ChildProcess } from "node:child_process";

/**
 * Claude Code CLI provider.
 *
 * Uses only officially supported, non-interactive execution:
 *   claude -p --output-format stream-json --verbose [--json-schema] [--resume]
 * Authentication is the user's existing Claude subscription (claude.ai login).
 * API-key authentication is treated as paid billing and refused unless the
 * operator explicitly enabled paid providers (disabled by default).
 *
 * Isolation: --restricted (ignores user/project settings & CLAUDE.md, confines
 * file tools to the working directory), --strict-mcp-config (no user MCP
 * servers) and Claude Code's own OS sandbox for Bash with a package-registry
 * network allow-list and deny rules for credential stores.
 */
export class ClaudeCodeProvider implements AIProvider {
  readonly id = "claude-code";
  readonly name = "Claude Code";
  readonly supportsMcp = true;
  private running = new Map<string, ChildProcess>();
  private stats = { executions: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 };

  private opts: { binary?: string; allowPaidApi?: boolean; allowedDomains?: string[]; lingerMs?: number };
  constructor(opts: { binary?: string; allowPaidApi?: boolean; allowedDomains?: string[]; lingerMs?: number } = {}) {
    this.opts = opts;
  }

  private get bin() {
    return this.opts.binary ?? process.env.CLAUDE_CODE_BIN ?? "claude";
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return {
      streaming: true,
      structuredOutput: true,
      codeEditing: true,
      workingDirectory: true,
      cancellation: true,
      timeouts: true,
      sessionContinuation: true,
      toolPermissions: true,
      osSandbox: process.platform === "darwin" || process.platform === "linux",
      vision: true,
      usageReporting: "tokens",
      maxComplexity: "complex",
      models: ["opus", "sonnet", "haiku"],
    };
  }

  async checkAvailability(): Promise<ProviderAvailability> {
    const version = commandVersion(this.bin);
    if (!version) return { installed: false, authenticated: "unknown", available: false, reason: "claude CLI not found on PATH" };
    const r = spawnCli({ file: this.bin, args: ["auth", "status"], cwd: tmpdir(), timeoutMs: 20_000, env: this.env() });
    const res = await r.done;
    const status = safeJsonParse<Record<string, unknown>>(res.stdout, {});
    if (res.code !== 0 || status.loggedIn !== true) {
      return { installed: true, version, authenticated: "no", available: false, reason: "Claude Code is not logged in (run `claude` and sign in with your subscription)" };
    }
    const method = String(status.authMethod ?? "unknown");
    const subscription = method === "claude.ai" || method === "oauth" || method === "claude.ai-oauth";
    if (!subscription && !this.opts.allowPaidApi) {
      return {
        installed: true,
        version,
        authenticated: "yes",
        available: false,
        reason: `Claude Code is authenticated via "${method}" (paid API billing). Paid APIs are disabled by default; sign in with a Claude subscription instead.`,
      };
    }
    return { installed: true, version, authenticated: "yes", available: true, reason: `subscription: ${String(status.subscriptionType ?? "unknown")}`, models: ["opus", "sonnet", "haiku"] };
  }

  /**
   * Environment for the CLI: an allow-list (no tokens, API keys or cloud
   * credentials reach the agent's tools); API keys only if paid APIs were
   * explicitly enabled by the operator, which the default config forbids.
   */
  private env(): NodeJS.ProcessEnv {
    const keys = ["CLAUDE_CONFIG_DIR"];
    if (this.opts.allowPaidApi) keys.push("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN");
    return agentEnv(keys, { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  }

  buildSettings(req: AgentExecutionRequest): Record<string, unknown> {
    const deny = sensitivePaths().flatMap((p) => [`Read(${p}/**)`, `Edit(${p}/**)`]);
    // Permission deny rules only govern Claude's file tools; shell commands are
    // confined by the OS sandbox, which needs its own read-deny list (verified:
    // without it `head ~/.aws/credentials` succeeds inside the sandbox).
    const denyRead = denyReadPaths(workspaceKeepPaths(req.cwd), [process.env.CLAUDE_CONFIG_DIR ?? "", process.env.CODEX_HOME ?? ""]);
    return {
      sandbox: {
        enabled: true,
        filesystem: { denyRead },
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        // allowLocalBinding: dev servers and HTTP integration tests (supertest, Playwright) must listen on localhost.
        network: { allowedDomains: req.allowNetwork ? (this.opts.allowedDomains ?? DEFAULT_ALLOWED_DOMAINS) : [], allowLocalBinding: true },
      },
      permissions: { deny, defaultMode: req.mode === "code" ? "acceptEdits" : "default" },
      includeCoAuthoredBy: false,
    };
  }

  /** MCP config for --mcp-config; stdio servers are launched through mcpLaunch (OS sandbox unless disabled per server). */
  buildMcpConfig(req: AgentExecutionRequest): { config: { mcpServers: Record<string, unknown> }; unsandboxed: string[]; dropped: string[] } {
    const mcpServers: Record<string, unknown> = {};
    const unsandboxed: string[] = [];
    const dropped: string[] = [];
    for (const m of req.mcpServers ?? []) {
      if (m.transport !== "stdio") {
        // Same shape as `claude mcp add --transport http <name> <url>` so a one-time OAuth sign-in can match.
        mcpServers[m.name] = Object.keys(m.headers).length ? { type: m.transport, url: m.url, headers: m.headers } : { type: m.transport, url: m.url };
        continue;
      }
      const l = mcpLaunch(m, req.cwd);
      if (!l.sandboxed) unsandboxed.push(m.name);
      dropped.push(...l.dropped);
      mcpServers[m.name] = { type: "stdio", command: l.command, args: l.args, env: l.env };
    }
    return { config: { mcpServers }, unsandboxed, dropped };
  }

  buildArgs(req: AgentExecutionRequest, systemPromptFile: string, mcpConfigFile?: string | null): string[] {
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--restricted",
      "--strict-mcp-config",
      "--settings",
      JSON.stringify(this.buildSettings(req)),
      "--append-system-prompt-file",
      systemPromptFile,
    ];
    if (req.mode === "code") {
      args.push("--tools", "Read Edit Write Glob Grep Bash TodoWrite", "--permission-mode", "acceptEdits");
    } else {
      // Analysis/review: may inspect and run read-only commands, never edit.
      args.push("--tools", "Read Glob Grep Bash", "--permission-mode", "default", "--disallowedTools", "Edit Write NotebookEdit");
    }
    // Headless sessions cannot answer approval prompts: compound shell commands
    // (`cd x && npm test`) would be refused. Bash is pre-approved because the OS
    // sandbox (allowUnsandboxedCommands: false) still confines every command.
    const mcpTools = mcpConfigFile ? (req.mcpServers ?? []).map((m: McpServer) => `mcp__${m.name}`) : [];
    args.push("--allowedTools", ["Bash", ...mcpTools].join(" "));
    // Only the studio's connected servers: --strict-mcp-config (above) ignores every other MCP configuration.
    if (mcpConfigFile) args.push("--mcp-config", mcpConfigFile);
    if (req.outputSchema) args.push("--json-schema", JSON.stringify(req.outputSchema));
    if (req.model) args.push("--model", req.model);
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    return args;
  }

  /** Runs the request; a resume of a session the CLI cannot find is repeated once in a fresh session. */
  execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    return runWithFreshSessionFallback(req, (r) => this.executeOnce(r));
  }

  private async executeOnce(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    this.stats.executions++;
    const dir = mkdtempSync(join(tmpdir(), "aicrew-claude-"));
    const sysFile = join(dir, "system.md");
    writeFileSync(sysFile, req.systemPrompt);
    let final: Record<string, unknown> | null = null;
    let sessionId: string | null = null;
    let lastText = "";
    let toolEvents = 0;
    let proc: SpawnedCli | null = null;
    // The result belongs to the latest answer: cleared as soon as the agent starts another turn.
    let resultCurrent = false;
    let answerId: unknown = null;
    const hasResult = () => resultCurrent;
    const emit = req.onEvent ?? (() => {});

    const parser = new JsonLineParser(
      (o) => {
        const type = o.type as string;
        // Progress events of a hung background command are not agent work and must not prolong the wait.
        if (type === "assistant" || type === "user" || (type === "system" && (o.subtype === "init" || o.subtype === "api_retry"))) proc?.activity();
        if (type === "system" && o.subtype === "init") {
          resultCurrent = false;
          sessionId = (o.session_id as string) ?? sessionId;
          emit({ stream: "system", text: `session ${sessionId} model=${String(o.model ?? "")}` });
        } else if (type === "assistant") {
          resultCurrent = false;
          const content = ((o.message as Record<string, unknown>)?.content ?? []) as Array<Record<string, unknown>>;
          for (const c of content) {
            if (c.type === "text" && typeof c.text === "string") {
              lastText = c.text;
              emit({ stream: "stdout", text: c.text });
            } else if (c.type === "tool_use") {
              toolEvents++;
              // StructuredOutput is the final answer (--json-schema); any other tool means the agent goes on.
              if (c.name === "StructuredOutput") {
                answerId = c.id;
                proc?.answered(hasResult);
              } else proc?.working();
              const input = c.input as Record<string, unknown>;
              const brief = input?.command ?? input?.file_path ?? input?.pattern ?? input?.path ?? "";
              emit({ stream: "tool", text: `${String(c.name)} ${String(brief).slice(0, 300)}` });
            }
          }
        } else if (type === "user") {
          const content = ((o.message as Record<string, unknown>)?.content ?? []) as Array<Record<string, unknown>>;
          for (const c of content) {
            if (c.type === "tool_result" && c.is_error && answerId && c.tool_use_id === answerId) proc?.working(); // rejected answer: the agent tries again
            if (c.type === "tool_result" && c.is_error) emit({ stream: "tool", text: `tool error: ${String(typeof c.content === "string" ? c.content : JSON.stringify(c.content)).slice(0, 400)}` });
          }
        } else if (type === "result") {
          final = o;
          resultCurrent = true;
          proc?.answered(hasResult);
          sessionId = (o.session_id as string) ?? sessionId;
        }
      },
      (t) => emit({ stream: "stdout", text: t }),
    );

    // Secrets of MCP servers: a mode-600 file inside the studio home (unreadable for the agent's sandbox),
    // never on the command line; removed when the session ends - also when setup or spawn fails.
    let mcpFile: string | null = null;
    let res: Awaited<ReturnType<typeof spawnCli>["done"]>;
    try {
      if (req.mcpServers?.length) {
        const { config, unsandboxed, dropped } = this.buildMcpConfig(req);
        const runDir = join(studioHome(), "run");
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        mcpFile = join(runDir, `mcp-${newToken().slice(0, 16)}.json`);
        writeFileSync(mcpFile, JSON.stringify(config), { mode: 0o600 });
        chmodSync(mcpFile, 0o600);
        if (unsandboxed.length) emit({ stream: "system", text: `MCP servers without OS sandbox: ${unsandboxed.join(", ")}` });
        if (dropped.length) emit({ stream: "system", text: `MCP sandbox: not granting read access to ${dropped.join(", ")} (protected location)` });
      }
      proc = spawnCli({
        file: this.bin,
        args: this.buildArgs(req, sysFile, mcpFile),
        cwd: req.cwd,
        stdin: req.prompt,
        env: this.env(),
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        onStdout: (t) => parser.push(t),
        onStderr: (t) => emit({ stream: "stderr", text: t }),
        lingerMs: this.opts.lingerMs,
        onLeftoversStopped: (n) => emit({ stream: "system", text: `stopped ${n} background process(es) the agent left running after its final answer` }),
      });
      this.running.set(req.executionId, proc.child);
      res = await proc.done;
    } finally {
      this.running.delete(req.executionId);
      rmSync(dir, { recursive: true, force: true });
      if (mcpFile) rmSync(mcpFile, { force: true });
    }
    parser.flush();

    const durationMs = Date.now() - started;
    const f = final as Record<string, unknown> | null;
    const usageRaw = (f?.usage ?? {}) as Record<string, number>;
    const usage = f
      ? {
          inputTokens: (usageRaw.input_tokens ?? 0) + (usageRaw.cache_creation_input_tokens ?? 0),
          cachedInputTokens: usageRaw.cache_read_input_tokens ?? 0,
          outputTokens: usageRaw.output_tokens ?? 0,
          // Reported by the CLI at list price; with a subscription this is NOT billed.
          reportedCostUsd: typeof f.total_cost_usd === "number" ? (f.total_cost_usd as number) : undefined,
          durationApiMs: f.duration_api_ms as number | undefined,
        }
      : null;
    if (usage) {
      this.stats.inputTokens += usage.inputTokens;
      this.stats.outputTokens += usage.outputTokens;
    }

    if (res.cancelled) {
      return { status: "cancelled", output: null, text: lastText, sessionId, failureClass: "cancelled", error: "cancelled", retryAfterMs: null, usage, durationMs };
    }
    if (res.timedOut) {
      this.stats.failed++;
      return { status: "failed", output: null, text: lastText, sessionId, failureClass: "timeout", error: `Claude Code timed out after ${Math.round(req.timeoutMs / 60000)} min`, retryAfterMs: null, usage, durationMs };
    }
    if (!f || f.is_error || (res.code !== 0 && !res.endedAfterResult)) {
      const errText = redact([f?.result, f?.subtype, res.stderr.slice(-4000), res.code !== 0 ? `exit ${res.code}` : ""].filter(Boolean).join("\n"));
      // The CLI's own error (not the agent's text): a non-success result subtype or stderr, before any tool use.
      const cliError = `${f && f.subtype !== "success" ? String(f.result ?? "") : ""}\n${res.stderr.slice(-4000)}`;
      const resumeNotFound = Boolean(req.resumeSessionId) && toolEvents === 0 && durationMs < RESUME_FAILURE_MAX_MS && cliError.includes(CLAUDE_RESUME_NOT_FOUND);
      const cls = resumeNotFound ? { failureClass: "session_not_found" as const, retryAfterMs: null } : classifyProviderError(errText, res.code);
      this.stats.failed++;
      return { status: "failed", output: null, text: lastText, sessionId, failureClass: cls.failureClass, error: errText || "Claude Code failed without output", retryAfterMs: cls.retryAfterMs, usage, durationMs };
    }
    let output: Record<string, unknown> | null = null;
    if (req.outputSchema) {
      output = (f.structured_output as Record<string, unknown>) ?? safeJsonParse(f.result as string, null);
      if (!output) {
        this.stats.failed++;
        return { status: "failed", output: null, text: String(f.result ?? ""), sessionId, failureClass: "implementation_bug", error: "Structured output missing from Claude Code result", retryAfterMs: null, usage, durationMs };
      }
    }
    this.stats.succeeded++;
    return { status: "succeeded", output, text: String(f.result ?? lastText), sessionId, failureClass: null, error: null, retryAfterMs: null, usage, durationMs };
  }

  async cancel(executionId: string): Promise<void> {
    const c = this.running.get(executionId);
    if (c?.pid) {
      try {
        process.kill(-c.pid, "SIGTERM");
      } catch {
        c.kill("SIGTERM");
      }
    }
  }

  async getUsage(): Promise<ProviderUsage> {
    return {
      ...this.stats,
      // Claude Code does not expose remaining subscription quota programmatically.
      remainingQuota: null,
    };
  }
}

export default (opts?: ConstructorParameters<typeof ClaudeCodeProvider>[0]) => new ClaudeCodeProvider(opts);
