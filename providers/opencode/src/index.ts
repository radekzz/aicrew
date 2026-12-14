import { homedir } from "node:os";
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
import { agentEnv, workspaceKeepPaths, wrapCommand } from "@aicrew/security";
import { extractJsonObject, redact } from "@aicrew/shared";

/**
 * Optional OpenCode adapter (`opencode run`). OpenCode has no built-in OS
 * sandbox, so the whole CLI process is wrapped in the studio sandbox with its
 * own config/credential directory made readable. Structured output is
 * requested in the prompt and extracted from the final message.
 *
 * Status: implemented against the documented `opencode run` interface; not
 * verified on this machine unless `opencode` is installed (see KNOWN_ISSUES.md).
 */
export class OpenCodeProvider implements AIProvider {
  readonly id = "opencode";
  readonly name = "OpenCode";
  private running = new Map<string, ChildProcess>();
  private stats = { executions: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 };

  private opts: { binary?: string; model?: string };
  constructor(opts: { binary?: string; model?: string } = {}) {
    this.opts = opts;
  }

  private get bin() {
    return this.opts.binary ?? process.env.OPENCODE_BIN ?? "opencode";
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    return {
      streaming: true,
      structuredOutput: false,
      codeEditing: true,
      workingDirectory: true,
      cancellation: true,
      timeouts: true,
      sessionContinuation: true,
      toolPermissions: false,
      osSandbox: true,
      vision: false,
      usageReporting: "none",
      maxComplexity: "standard",
      models: [],
    };
  }

  async checkAvailability(): Promise<ProviderAvailability> {
    const version = commandVersion(this.bin);
    if (!version) return { installed: false, authenticated: "unknown", available: false, reason: "opencode CLI not installed (optional provider)" };
    const r = spawnCli({ file: this.bin, args: ["auth", "list"], cwd: homedir(), timeoutMs: 15_000 });
    const res = await r.done;
    const authed = res.code === 0 && /\S/.test(res.stdout) && !/no credentials|0 credentials/i.test(res.stdout);
    // OpenCode's stored credentials are frequently API keys (pay per use) and the
    // studio cannot tell them apart from subscription logins. It therefore stays
    // disabled until the operator confirms it is logged in with a subscription.
    if (process.env.STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED !== "1") {
      return {
        installed: true,
        version,
        authenticated: authed ? "yes" : "unknown",
        available: false,
        reason: "disabled: set STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1 after verifying OpenCode uses a subscription login (never an API key)",
      };
    }
    return { installed: true, version, authenticated: authed ? "yes" : "unknown", available: authed, reason: authed ? "credentials configured (operator confirmed subscription)" : "not logged in" };
  }

  /** Runs the request; a resume of a session the CLI cannot find is repeated once in a fresh session. */
  execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    return runWithFreshSessionFallback(req, (r) => this.executeOnce(r));
  }

  private async executeOnce(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    this.stats.executions++;
    const instructions = req.outputSchema
      ? `\n\nWhen finished, reply with ONLY a JSON object matching this JSON Schema (no prose):\n${JSON.stringify(req.outputSchema)}`
      : "";
    const prompt = `${req.systemPrompt}\n\n---\n\n${req.prompt}${instructions}`;
    const args = ["run", "--format", "json"];
    if (req.resumeSessionId) args.push("--session", req.resumeSessionId);
    if (req.model ?? this.opts.model) args.push("--model", (req.model ?? this.opts.model)!);
    args.push(prompt);

    const h = homedir();
    const wrapped = wrapCommand(this.bin, args, {
      writablePaths: [req.cwd],
      readablePaths: [join(h, ".local", "share", "opencode"), join(h, ".config", "opencode"), ...workspaceKeepPaths(req.cwd).slice(1)],
      extraWritable: [join(h, ".local", "share", "opencode"), join(h, ".local", "state", "opencode")],
      allowNetwork: true, // the model API itself needs the network
    });

    let sessionId: string | null = null;
    let text = "";
    const emit = req.onEvent ?? (() => {});
    const parser = new JsonLineParser(
      (o) => {
        if (typeof o.sessionID === "string") sessionId = o.sessionID;
        const part = (o.part ?? {}) as Record<string, unknown>;
        if (part.type === "text" && typeof part.text === "string") {
          text = part.text;
          emit({ stream: "stdout", text: part.text });
        } else if (part.type === "tool") {
          emit({ stream: "tool", text: `${String(part.tool ?? "tool")} ${JSON.stringify((part.state as Record<string, unknown>)?.input ?? {}).slice(0, 300)}` });
        }
      },
      (t) => {
        text += t + "\n";
        emit({ stream: "stdout", text: t });
      },
    );
    const proc = spawnCli({
      file: wrapped.file,
      args: wrapped.args,
      cwd: req.cwd,
      // Allow-list environment: API-key variables are never forwarded.
      env: agentEnv(["OPENCODE_CONFIG"]),
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onStdout: (t) => parser.push(t),
      onStderr: (t) => emit({ stream: "stderr", text: t }),
    });
    this.running.set(req.executionId, proc.child);
    const res = await proc.done;
    parser.flush();
    this.running.delete(req.executionId);
    const durationMs = Date.now() - started;
    if (res.cancelled) return { status: "cancelled", output: null, text, sessionId, failureClass: "cancelled", error: "cancelled", retryAfterMs: null, usage: null, durationMs };
    if (res.timedOut || res.code !== 0) {
      const err = redact(`${res.stderr.slice(-4000)}\nexit ${res.code}`);
      const cls = res.timedOut ? { failureClass: "timeout" as const, retryAfterMs: null } : classifyProviderError(err, res.code);
      this.stats.failed++;
      return { status: "failed", output: null, text, sessionId, failureClass: cls.failureClass, error: err, retryAfterMs: cls.retryAfterMs, usage: null, durationMs };
    }
    const output = req.outputSchema ? extractJsonObject(text) : null;
    if (req.outputSchema && !output) {
      this.stats.failed++;
      return { status: "failed", output: null, text, sessionId, failureClass: "implementation_bug", error: "OpenCode returned no parseable JSON", retryAfterMs: null, usage: null, durationMs };
    }
    this.stats.succeeded++;
    return { status: "succeeded", output, text, sessionId, failureClass: null, error: null, retryAfterMs: null, usage: null, durationMs };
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
    return { ...this.stats, inputTokens: null, outputTokens: null, remainingQuota: null };
  }
}

export default (opts?: ConstructorParameters<typeof OpenCodeProvider>[0]) => new OpenCodeProvider(opts);
