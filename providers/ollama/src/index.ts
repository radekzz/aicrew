import type {
  AgentExecutionRequest,
  AgentExecutionResult,
  AIProvider,
  ProviderAvailability,
  ProviderCapabilities,
  ProviderUsage,
} from "@aicrew/provider-sdk";
import { extractJsonObject } from "@aicrew/shared";

/**
 * Ollama provider (local models via the official HTTP API).
 *
 * Intended for light tasks only: classification, log summarisation, context
 * compression, documentation drafts and basic planning. It cannot edit files
 * (no tool runtime), so it is never routed "code" mode tasks, and routing
 * never sends "complex" tasks to it.
 */
export class OllamaProvider implements AIProvider {
  readonly id = "ollama";
  readonly name = "Ollama (local models)";
  private controllers = new Map<string, AbortController>();
  private stats = { executions: 0, succeeded: 0, failed: 0, inputTokens: 0, outputTokens: 0 };

  private opts: { host?: string; defaultModel?: string; roleModels?: Record<string, string> };
  constructor(opts: { host?: string; defaultModel?: string; roleModels?: Record<string, string> } = {}) {
    this.opts = opts;
  }

  private get host() {
    return (this.opts.host ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  }

  async getCapabilities(): Promise<ProviderCapabilities> {
    const avail = await this.checkAvailability();
    return {
      streaming: true,
      structuredOutput: true,
      codeEditing: false,
      workingDirectory: false,
      cancellation: true,
      timeouts: true,
      sessionContinuation: false,
      toolPermissions: false,
      osSandbox: false,
      vision: false,
      usageReporting: "tokens",
      maxComplexity: "light",
      models: avail.models ?? [],
    };
  }

  async checkAvailability(): Promise<ProviderAvailability> {
    try {
      const r = await fetch(`${this.host}/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return { installed: true, authenticated: "yes", available: false, reason: `Ollama responded ${r.status}` };
      const j = (await r.json()) as { models?: Array<{ name: string }> };
      const models = (j.models ?? []).map((m) => m.name);
      if (models.length === 0) return { installed: true, authenticated: "yes", available: false, reason: "Ollama is running but no models are pulled", models };
      return { installed: true, authenticated: "yes", available: true, models, reason: `${models.length} local model(s)` };
    } catch {
      return { installed: false, authenticated: "unknown", available: false, reason: `Ollama not reachable at ${this.host}` };
    }
  }

  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    this.stats.executions++;
    if (req.mode === "code") {
      this.stats.failed++;
      return { status: "failed", output: null, text: "", sessionId: null, failureClass: "provider_failure", error: "Ollama provider cannot edit repositories (code mode unsupported)", retryAfterMs: null, usage: null, durationMs: 0 };
    }
    const avail = await this.checkAvailability();
    const model = req.model ?? this.opts.defaultModel ?? avail.models?.[0];
    if (!model) {
      this.stats.failed++;
      return { status: "failed", output: null, text: "", sessionId: null, failureClass: "provider_failure", error: avail.reason ?? "no model", retryAfterMs: null, usage: null, durationMs: 0 };
    }
    const ctrl = new AbortController();
    this.controllers.set(req.executionId, ctrl);
    const timer = setTimeout(() => ctrl.abort(), req.timeoutMs);
    req.signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
    try {
      const r = await fetch(`${this.host}/api/chat`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          stream: true,
          format: req.outputSchema ?? undefined,
          options: { temperature: 0.2 },
          messages: [
            { role: "system", content: req.systemPrompt },
            { role: "user", content: req.prompt },
          ],
        }),
      });
      if (!r.ok || !r.body) throw new Error(`Ollama HTTP ${r.status}: ${await r.text()}`);
      let text = "";
      let usage: AgentExecutionResult["usage"] = null;
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const o = JSON.parse(line) as { message?: { content?: string }; done?: boolean; prompt_eval_count?: number; eval_count?: number };
          if (o.message?.content) {
            text += o.message.content;
            req.onEvent?.({ stream: "stdout", text: o.message.content });
          }
          if (o.done) usage = { inputTokens: o.prompt_eval_count, outputTokens: o.eval_count };
        }
      }
      const output = req.outputSchema ? extractJsonObject(text) : null;
      if (req.outputSchema && !output) throw new Error("Local model returned no parseable JSON");
      this.stats.succeeded++;
      this.stats.inputTokens += usage?.inputTokens ?? 0;
      this.stats.outputTokens += usage?.outputTokens ?? 0;
      return { status: "succeeded", output, text, sessionId: null, failureClass: null, error: null, retryAfterMs: null, usage, durationMs: Date.now() - started };
    } catch (e) {
      const cancelled = req.signal?.aborted ?? false;
      this.stats.failed++;
      return {
        status: cancelled ? "cancelled" : "failed",
        output: null,
        text: "",
        sessionId: null,
        failureClass: cancelled ? "cancelled" : ctrl.signal.aborted ? "timeout" : /fetch failed|ECONNREFUSED/.test(String(e)) ? "infrastructure_failure" : "provider_failure",
        error: String(e),
        retryAfterMs: null,
        usage: null,
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
      this.controllers.delete(req.executionId);
    }
  }

  async cancel(executionId: string): Promise<void> {
    this.controllers.get(executionId)?.abort();
  }

  async getUsage(): Promise<ProviderUsage> {
    return { ...this.stats, remainingQuota: { description: "local model - no quota" } };
  }
}

export default (opts?: ConstructorParameters<typeof OllamaProvider>[0]) => new OllamaProvider(opts);
