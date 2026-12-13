import type { ExecutionMode, FailureClass, McpServer } from "@aicrew/shared";
export * from "./cli.ts";

export interface ProviderCapabilities {
  streaming: boolean;
  structuredOutput: boolean;
  codeEditing: boolean;
  workingDirectory: boolean;
  cancellation: boolean;
  timeouts: boolean;
  sessionContinuation: boolean;
  toolPermissions: boolean;
  osSandbox: boolean;
  vision: boolean;
  usageReporting: "tokens" | "none";
  /** Suitable complexity ceiling for routing. */
  maxComplexity: "light" | "standard" | "complex";
  models: string[];
}

export interface ProviderAvailability {
  installed: boolean;
  authenticated: "yes" | "no" | "unknown";
  available: boolean;
  version?: string;
  reason?: string;
  models?: string[];
}

export interface AgentExecutionRequest {
  executionId: string;
  cwd: string;
  mode: ExecutionMode;
  systemPrompt: string;
  prompt: string;
  outputSchema: Record<string, unknown> | null;
  model: string | null;
  timeoutMs: number;
  allowNetwork: boolean;
  resumeSessionId?: string | null;
  /** Images attached to the prompt (absolute paths), for vision-capable providers. */
  images?: string[];
  /** Connected MCP servers for this session (only providers with supportsMcp use them). */
  mcpServers?: McpServer[];
  onEvent?: (e: AgentStreamEvent) => void;
  signal?: AbortSignal;
}

export interface AgentStreamEvent {
  stream: "stdout" | "stderr" | "system" | "tool";
  text: string;
}

export interface AgentExecutionResult {
  status: "succeeded" | "failed" | "cancelled";
  output: Record<string, unknown> | null;
  text: string;
  sessionId: string | null;
  failureClass: FailureClass | null;
  error: string | null;
  retryAfterMs: number | null;
  usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reportedCostUsd?: number; durationApiMs?: number } | null;
  durationMs: number;
}

export interface ProviderUsage {
  executions: number;
  succeeded: number;
  failed: number;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Remaining quota is never fabricated: null when the provider does not expose it. */
  remainingQuota: null | { description: string };
}

export interface AIProvider {
  id: string;
  name: string;
  /** Can give MCP servers to its agent sessions. */
  supportsMcp?: boolean;
  getCapabilities(): Promise<ProviderCapabilities>;
  checkAvailability(): Promise<ProviderAvailability>;
  execute(request: AgentExecutionRequest): Promise<AgentExecutionResult>;
  cancel(executionId: string): Promise<void>;
  getUsage(): Promise<ProviderUsage>;
}

// ---------------------------------------------------------------------------
// Error classification shared by CLI providers
// ---------------------------------------------------------------------------

export function classifyProviderError(text: string, exitCode: number | null): { failureClass: FailureClass; retryAfterMs: number | null } {
  const t = text.toLowerCase();
  const resetMatch = text.match(/(?:reset|resets|try again)[^\d]{0,30}(\d{1,2}(?::\d{2})?\s?(?:am|pm)?)/i);
  const inMatch = text.match(/(?:in|after)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i);
  let retryAfterMs: number | null = null;
  if (inMatch) {
    const n = Number(inMatch[1]);
    const u = inMatch[2].toLowerCase();
    retryAfterMs = n * (u.startsWith("h") ? 3_600_000 : u.startsWith("m") ? 60_000 : 1000);
  }
  const epoch = text.match(/limit reached\|(\d{10})/i);
  if (epoch) retryAfterMs = Math.max(60_000, Number(epoch[1]) * 1000 - Date.now());

  if (/usage limit|rate.?limit|too many requests|\b429\b|quota|limit reached|overloaded|\b529\b|capacity/.test(t)) {
    return { failureClass: "rate_limited", retryAfterMs: retryAfterMs ?? (resetMatch ? 30 * 60_000 : 5 * 60_000) };
  }
  if (/not logged in|unauthori[sz]ed|\b401\b|authentication|please (log|sign) ?in|invalid api key|login required|expired token|oauth/.test(t)) {
    return { failureClass: "missing_credentials", retryAfterMs: null };
  }
  if (/command not found|enoent|no such file or directory.*(claude|codex|opencode|ollama)/.test(t)) {
    return { failureClass: "provider_failure", retryAfterMs: null };
  }
  if (/econnrefused|econnreset|etimedout|network|socket hang up|getaddrinfo|503|502|service unavailable/.test(t)) {
    return { failureClass: "infrastructure_failure", retryAfterMs: 60_000 };
  }
  if (/timed out|timeout/.test(t)) return { failureClass: "timeout", retryAfterMs: null };
  if (exitCode === 130 || exitCode === 143) return { failureClass: "cancelled", retryAfterMs: null };
  return { failureClass: "provider_failure", retryAfterMs: null };
}

/** Provider failures that should route the task elsewhere instead of counting as an attempt. */
export const PROVIDER_LEVEL_FAILURES: ReadonlySet<string> = new Set([
  "rate_limited",
  "missing_credentials",
  "provider_failure",
  "infrastructure_failure",
]);

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export class ProviderRegistry {
  private providers = new Map<string, AIProvider>();
  register(p: AIProvider): void {
    this.providers.set(p.id, p);
  }
  get(id: string): AIProvider | undefined {
    return this.providers.get(id);
  }
  list(): AIProvider[] {
    return [...this.providers.values()];
  }
}

/** Parses newline-delimited JSON incrementally (CLI stream output). */
export class JsonLineParser {
  private buf = "";
  private onObject: (o: Record<string, unknown>) => void;
  private onText?: (t: string) => void;
  constructor(onObject: (o: Record<string, unknown>) => void, onText?: (t: string) => void) {
    this.onObject = onObject;
    this.onText = onText;
  }
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      if (line.startsWith("{")) {
        try {
          this.onObject(JSON.parse(line));
          continue;
        } catch {
          /* fallthrough to text */
        }
      }
      this.onText?.(line);
    }
  }
  flush(): void {
    if (this.buf.trim()) this.push("\n");
  }
}
