import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
  classifyProviderError,
  runWithFreshSessionFallback,
  commandVersion,
  JsonLineParser,
  spawnCli,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AIProvider,
  type ProviderAvailability,
  type ProviderCapabilities,
  type ProviderUsage,
} from "@aicrew/provider-sdk";
import { redact, safeJsonParse, extractJsonObject } from "@aicrew/shared";
import { agentEnv } from "@aicrew/security";

/**
 * OpenAI Codex CLI provider.
 *
 * Officially supported non-interactive mode:
 *   codex exec --json -C <dir> --sandbox <read-only|workspace-write> --output-schema <file> -o <file> -
 * Authentication: the user's ChatGPT subscription login. API-key login is
 * paid billing and refused unless explicitly enabled.
 * --ignore-user-config keeps the user's personal MCP servers/profiles out of
 * studio agents (auth still comes from CODEX_HOME).
 */
export class CodexProvider implements AIProvider {
  readonly id = "codex";
  readonly name = "OpenAI Codex CLI";
  private running = new Map<string, ChildProcess>();
  private stats = { executions: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 };

  private opts: { binary?: string; allowPaidApi?: boolean };
  constructor(opts: { binary?: string; allowPaidApi?: boolean } = {}) {
    this.opts = opts;
  }

  private get bin() {
    return this.opts.binary ?? process.env.CODEX_BIN ?? "codex";
  }

  /** Allow-list environment (see agentEnv); API keys only with an explicit paid-API opt-in. */
  private env(): NodeJS.ProcessEnv {
    const keys = ["CODEX_HOME"];
    if (this.opts.allowPaidApi) keys.push("OPENAI_API_KEY", "CODEX_API_KEY");
    return agentEnv(keys);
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
      osSandbox: true,
      vision: true,
      usageReporting: "tokens",
      maxComplexity: "complex",
      models: [],
    };
  }

  async checkAvailability(): Promise<ProviderAvailability> {
    const version = commandVersion(this.bin);
    if (!version) return { installed: false, authenticated: "unknown", available: false, reason: "codex CLI not found on PATH" };
    const r = spawnCli({ file: this.bin, args: ["login", "status"], cwd: tmpdir(), timeoutMs: 20_000, env: this.env() });
    const res = await r.done;
    const text = `${res.stdout}\n${res.stderr}`;
    if (res.code !== 0 || /not logged in/i.test(text)) {
      return { installed: true, version, authenticated: "no", available: false, reason: "Codex is not logged in (run `codex login` with your ChatGPT account)" };
    }
    if (/api key/i.test(text) && !this.opts.allowPaidApi) {
      return { installed: true, version, authenticated: "yes", available: false, reason: "Codex is authenticated with an API key (paid billing). Paid APIs are disabled by default; use `codex login` with ChatGPT." };
    }
    return { installed: true, version, authenticated: "yes", available: true, reason: text.trim().split("\n").pop() };
  }

  buildArgs(req: AgentExecutionRequest, files: { schema?: string; last: string }): string[] {
    const args: string[] = ["exec"];
    if (req.resumeSessionId) args.push("resume", req.resumeSessionId);
    args.push(
      "--json",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-o",
      files.last,
    );
    if (!req.resumeSessionId) {
      args.push("-C", req.cwd, "--sandbox", req.mode === "code" ? "workspace-write" : "read-only");
    } else {
      // `exec resume` has no --sandbox flag; the same policy is set via config override.
      args.push("-c", `sandbox_mode="${req.mode === "code" ? "workspace-write" : "read-only"}"`);
    }
    // Codex's sandbox cannot deny reads outside the workspace (verified with
    // `codex sandbox`: ~/.aws is readable; permissions.filesystem.deny_read is
    // only honoured from managed requirements). Agent commands therefore never
    // get network access, which removes the exfiltration channel. Dependency
    // installation happens afterwards in the worker's own sandbox.
    args.push("-c", "sandbox_workspace_write.network_access=false");
    if (files.schema) args.push("--output-schema", files.schema);
    if (req.model) args.push("-m", req.model);
    for (const img of req.images ?? []) args.push("-i", img);
    args.push("-");
    return args;
  }

  /** Runs the request; a resume of a session the CLI cannot find is repeated once in a fresh session. */
  execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    return runWithFreshSessionFallback(req, (r) => this.executeOnce(r));
  }

  private async executeOnce(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    this.stats.executions++;
    const dir = mkdtempSync(join(tmpdir(), "aicrew-codex-"));
    const last = join(dir, "last.txt");
    let schemaFile: string | undefined;
    if (req.outputSchema) {
      schemaFile = join(dir, "schema.json");
      writeFileSync(schemaFile, JSON.stringify(req.outputSchema));
    }
    const emit = req.onEvent ?? (() => {});
    let sessionId: string | null = req.resumeSessionId ?? null;
    let usage: AgentExecutionResult["usage"] = null;
    let turnError: string | null = null;
    let lastMessage = "";

    const parser = new JsonLineParser(
      (o) => {
        const type = String(o.type);
        if (type === "thread.started") {
          sessionId = String(o.thread_id ?? sessionId);
          emit({ stream: "system", text: `thread ${sessionId}` });
        } else if (type.startsWith("item.")) {
          const item = (o.item ?? {}) as Record<string, unknown>;
          const it = String(item.type);
          if (type === "item.completed" && it === "agent_message") {
            lastMessage = String(item.text ?? "");
            emit({ stream: "stdout", text: lastMessage });
          } else if (type === "item.started" && it === "command_execution") {
            emit({ stream: "tool", text: `$ ${String(item.command ?? "").slice(0, 400)}` });
          } else if (type === "item.completed" && it === "command_execution") {
            emit({ stream: "tool", text: `exit ${String(item.exit_code)} ${String(item.aggregated_output ?? "").slice(-300)}` });
          } else if (type === "item.completed" && it === "file_change") {
            const changes = (item.changes ?? []) as Array<{ path: string; kind: string }>;
            emit({ stream: "tool", text: `edit ${changes.map((c) => `${c.kind} ${c.path}`).join(", ")}` });
          } else if (type === "item.completed" && it === "reasoning") {
            emit({ stream: "system", text: String(item.text ?? "").slice(0, 500) });
          } else if (type === "item.completed" && it === "error") {
            const msg = String(item.message ?? "");
            if (!/unrecognized configuration/i.test(msg)) emit({ stream: "stderr", text: msg });
          }
        } else if (type === "turn.completed") {
          const u = (o.usage ?? {}) as Record<string, number>;
          usage = { inputTokens: u.input_tokens, cachedInputTokens: u.cached_input_tokens, outputTokens: u.output_tokens };
        } else if (type === "turn.failed") {
          turnError = String(((o.error ?? {}) as Record<string, unknown>).message ?? "turn failed");
        } else if (type === "error") {
          turnError = String(o.message ?? "error");
        }
      },
      (t) => {
        if (!/rmcp::transport|unrecognized configuration/i.test(t)) emit({ stream: "stderr", text: t });
      },
    );

    // Codex has no separate system prompt flag: the studio instructions lead the prompt.
    const fullPrompt = `${req.systemPrompt}\n\n---\n\n${req.prompt}`;
    const proc = spawnCli({
      file: this.bin,
      args: this.buildArgs(req, { schema: schemaFile, last }),
      cwd: req.cwd,
      stdin: fullPrompt,
      env: this.env(),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onStdout: (t) => parser.push(t),
      onStderr: (t) => parser.push(t.endsWith("\n") ? t : t + "\n"),
    });
    this.running.set(req.executionId, proc.child);
    const res = await proc.done;
    parser.flush();
    this.running.delete(req.executionId);
    const lastText = existsSync(last) ? readFileSync(last, "utf8") : lastMessage;
    rmSync(dir, { recursive: true, force: true });
    const durationMs = Date.now() - started;
    if (usage) {
      this.stats.inputTokens += (usage as { inputTokens?: number }).inputTokens ?? 0;
      this.stats.outputTokens += (usage as { outputTokens?: number }).outputTokens ?? 0;
    }

    if (res.cancelled) return { status: "cancelled", output: null, text: lastText, sessionId, failureClass: "cancelled", error: "cancelled", retryAfterMs: null, usage, durationMs };
    if (res.timedOut) {
      this.stats.failed++;
      return { status: "failed", output: null, text: lastText, sessionId, failureClass: "timeout", error: `Codex timed out after ${Math.round(req.timeoutMs / 60000)} min`, retryAfterMs: null, usage, durationMs };
    }
    if (res.code !== 0 || turnError) {
      const errText = redact([turnError, res.stderr.slice(-4000), `exit ${res.code}`].filter(Boolean).join("\n"));
      const cls = classifyProviderError(errText, res.code);
      this.stats.failed++;
      return { status: "failed", output: null, text: lastText, sessionId, failureClass: cls.failureClass, error: errText, retryAfterMs: cls.retryAfterMs, usage, durationMs };
    }
    let output: Record<string, unknown> | null = null;
    if (req.outputSchema) {
      output = safeJsonParse<Record<string, unknown> | null>(lastText, null) ?? extractJsonObject(lastText);
      if (!output) {
        this.stats.failed++;
        return { status: "failed", output: null, text: lastText, sessionId, failureClass: "implementation_bug", error: "Codex returned no parseable structured output", retryAfterMs: null, usage, durationMs };
      }
    }
    this.stats.succeeded++;
    return { status: "succeeded", output, text: lastText, sessionId, failureClass: null, error: null, retryAfterMs: null, usage, durationMs };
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
    // The Codex CLI does not expose remaining ChatGPT plan quota programmatically.
    return { ...this.stats, remainingQuota: null };
  }
}

export default (opts?: ConstructorParameters<typeof CodexProvider>[0]) => new CodexProvider(opts);
