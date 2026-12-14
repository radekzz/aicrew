import { z } from "zod";

/** The AI providers that ship with the studio (no custom CLI providers via settings). */
export const BUILTIN_PROVIDERS = ["claude-code", "codex", "opencode", "ollama"] as const;
export type BuiltinProvider = (typeof BUILTIN_PROVIDERS)[number];
/** Order used when neither the installation nor the project chose one. */
export const DEFAULT_PROVIDER_ORDER: string[] = [...BUILTIN_PROVIDERS];

/**
 * Model ids are passed to the CLIs as a separate argv element (never through a shell), and must not
 * look like a flag: letters/digits first, then a conservative set (covers "opus", "gpt-5-codex",
 * "anthropic/claude-sonnet-4", "qwen2.5-coder:7b").
 */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
export function isValidModelId(m: unknown): m is string {
  return typeof m === "string" && MODEL_ID.test(m);
}

const RoleId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "role ids are lower-case letters, digits and dashes");
const Provider = z.enum(BUILTIN_PROVIDERS);
const Model = z.string().regex(MODEL_ID, "invalid model id (letters, digits and . _ : / @ + - only; must not start with a dash)");

/** http(s) URL without credentials, query or fragment (Ollama API base). */
export const OllamaHost = z
  .string()
  .max(300)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash;
    } catch {
      return false;
    }
  }, "must be an http(s) URL such as http://127.0.0.1:11434 (no credentials, query or fragment)");

/**
 * Optional per-installation provider overrides (stored in $STUDIO_HOME/config.json). Everything is
 * optional: detected providers are used automatically with their own default models.
 */
export const ProviderSettingsInput = z
  .object({
    /** Providers never used by any project on this installation. */
    disabled: z.array(Provider).max(BUILTIN_PROVIDERS.length),
    /** Default preference order for projects that keep the default order. Empty = built-in order. */
    order: z.array(Provider).max(BUILTIN_PROVIDERS.length),
    /** Default model per provider (when no project/role override). Missing = the provider's own default. */
    models: z.partialRecord(Provider, Model),
    ollama: z.object({ host: OllamaHost, roleModels: z.record(RoleId, Model) }),
  })
  .strict()
  .refine((s) => new Set(s.order).size === s.order.length, "order lists a provider twice")
  .refine((s) => Object.keys(s.ollama.roleModels).length <= 100, "too many role models");
export type ProviderSettingsInput = z.infer<typeof ProviderSettingsInput>;

/** Effective global provider settings used by routing. */
export interface GlobalProviderSettings {
  disabled: string[];
  order: string[];
  models: Record<string, string>;
  ollamaRoleModels: Record<string, string>;
}

export const NO_PROVIDER_SETTINGS: GlobalProviderSettings = { disabled: [], order: [], models: {}, ollamaRoleModels: {} };
