import { ProviderRegistry, type AIProvider } from "@aicrew/provider-sdk";
import { ClaudeCodeProvider } from "@aicrew/provider-claude-code";
import { CodexProvider } from "@aicrew/provider-codex";
import { OllamaProvider } from "@aicrew/provider-ollama";
import { OpenCodeProvider } from "@aicrew/provider-opencode";

export interface ProviderOptions {
  ollamaHost?: string;
  ollamaRoleModels?: Record<string, string>;
  /** Extra provider modules: default export must be a factory returning an AIProvider. */
  plugins?: string[];
}

/**
 * Creates the provider registry. Paid API billing is never enabled here:
 * every built-in provider is constructed with allowPaidApi = false.
 */
export async function createProviderRegistry(opts: ProviderOptions = {}): Promise<ProviderRegistry> {
  const reg = new ProviderRegistry();
  reg.register(new ClaudeCodeProvider({ allowPaidApi: false }));
  reg.register(new CodexProvider({ allowPaidApi: false }));
  reg.register(new OpenCodeProvider());
  reg.register(new OllamaProvider({ host: opts.ollamaHost, roleModels: opts.ollamaRoleModels }));
  for (const mod of opts.plugins ?? []) {
    try {
      const m = (await import(mod)) as { default?: unknown; provider?: unknown };
      const factory = (m.provider ?? m.default) as (() => AIProvider) | undefined;
      if (typeof factory === "function") {
        const p = factory();
        if (p && typeof p.execute === "function" && typeof p.id === "string") reg.register(p);
      }
    } catch {
      /* not a provider plugin (could be an adapter plugin) */
    }
  }
  return reg;
}

export { ClaudeCodeProvider, CodexProvider, OllamaProvider, OpenCodeProvider };
