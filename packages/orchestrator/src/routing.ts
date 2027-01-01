import { DEFAULT_PROVIDER_ORDER, isValidModelId, type AgentDefinition, type GlobalProviderSettings, type ProviderStatus } from "@aicrew/shared";
import type { Store, Task, Worker } from "@aicrew/persistence";

/** Static knowledge about providers used for routing (capabilities that matter for scheduling). */
export const PROVIDER_TRAITS: Record<string, { codeEditing: boolean; structured: boolean; maxComplexity: number; vision: boolean }> = {
  "claude-code": { codeEditing: true, structured: true, maxComplexity: 3, vision: true },
  codex: { codeEditing: true, structured: true, maxComplexity: 3, vision: true },
  opencode: { codeEditing: true, structured: true, maxComplexity: 2, vision: false },
  ollama: { codeEditing: false, structured: true, maxComplexity: 1, vision: false },
};
/** Providers that can hand MCP servers to their agent sessions. */
export const MCP_PROVIDERS = new Set(["claude-code"]);
const COMPLEXITY = { light: 1, standard: 2, complex: 3 } as const;

export interface RouteDecision {
  provider: string;
  model: string | null;
  score: number;
  reasons: string[];
}

export interface RouteInput {
  task: Task;
  role: AgentDefinition;
  mode: "structured" | "code";
  worker: Worker;
  preferences: string[];
  disabled: string[];
  modelOverrides: Record<string, string>;
  /** Installation-wide default model per provider (used when no project/role override applies). */
  defaultModels?: Record<string, string>;
  /** Installation-wide Ollama model per role. */
  ollamaRoleModels?: Record<string, string>;
  needsVision?: boolean;
  /** The user attached images the task should take into account: prefer providers that can see them (others still allowed). */
  prefersVision?: boolean;
  /** The project has connected MCP servers: prefer providers that can use them (others still allowed). */
  needsMcp?: boolean;
  /** Provider that produced the work under review: reviews prefer a different one. */
  avoidProvider?: string | null;
  cooldowns: Array<{ workerId: string; providerId: string; cooldownUntil: number }>;
  stats: Array<{ provider: string; taskType: string; total: number; succeeded: number; avgMs: number }>;
  now: number;
}

/**
 * Dynamic provider selection (spec 6.5): capability fit, role preference,
 * user preference, availability on the worker, cooldowns (rate limits),
 * historical success rate and duration, independence for reviews.
 * Returns null when no authorised provider can run the task right now.
 */
export function routeProvider(input: RouteInput): RouteDecision | null {
  const { task, role, mode, worker } = input;
  const effectiveComplexity = Math.max(COMPLEXITY[task.complexity] ?? 2, COMPLEXITY[role.complexity] ?? 2);
  const candidates: RouteDecision[] = [];
  const forced = task.preferredProvider;

  for (const ps of worker.providers as ProviderStatus[]) {
    const reasons: string[] = [];
    const traits = ps.traits ?? PROVIDER_TRAITS[ps.id] ?? { codeEditing: true, structured: true, maxComplexity: 2, vision: false };
    if (!ps.available) continue;
    if (input.disabled.includes(ps.id)) continue;
    const cd = input.cooldowns.find((c) => c.workerId === worker.id && c.providerId === ps.id);
    if (cd && cd.cooldownUntil > input.now) continue;
    if (mode === "code" && !traits.codeEditing) continue;
    if (input.needsVision && !traits.vision) continue;
    if (traits.maxComplexity < effectiveComplexity) continue;

    let score = 0;
    if (forced && forced === ps.id) {
      score += 1000;
      reasons.push("forced by task");
    }
    const prefIdx = input.preferences.indexOf(ps.id);
    if (prefIdx >= 0) {
      score += 40 - prefIdx * 10;
      reasons.push(`user preference #${prefIdx + 1}`);
    }
    const roleIdx = role.preferredProviders.indexOf(ps.id);
    if (roleIdx >= 0) {
      score += 30 - roleIdx * 10;
      reasons.push(`role preference #${roleIdx + 1}`);
    }
    if (input.avoidProvider && input.avoidProvider === ps.id) {
      score -= 45;
      reasons.push("independence: differs from implementer/previous failure");
    }
    // Never against independence/failover: the provider to avoid gets no MCP bonus.
    if (input.needsMcp && MCP_PROVIDERS.has(ps.id) && input.avoidProvider !== ps.id) {
      score += 50;
      reasons.push("supports the project's MCP servers");
    }
    if (input.prefersVision && traits.vision) {
      score += 100;
      reasons.push("can see the attached images");
    }
    const st = input.stats.find((s) => s.provider === ps.id && s.taskType === task.type);
    if (st && st.total >= 3) {
      const rate = st.succeeded / st.total;
      score += Math.round((rate - 0.5) * 40);
      reasons.push(`history ${Math.round(rate * 100)}% success over ${st.total}`);
      if (st.avgMs > 20 * 60_000) score -= 5;
    }
    // Light tasks may go to local models to save subscription quota.
    if (traits.maxComplexity === 1 && effectiveComplexity === 1) {
      score += 15;
      reasons.push("light task suited for local model");
    }
    candidates.push({ provider: ps.id, model: pickModel(input, ps.id), score, reasons });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ?? null;
}

/**
 * Model for a provider: project override ("<provider>:<model>" per role or task type), then the
 * installation's Ollama role model, then the installation's default model, else null (the provider's
 * own default). Anything that is not a valid model id is ignored (it becomes a CLI argument).
 */
export function pickModel(input: Pick<RouteInput, "modelOverrides" | "defaultModels" | "ollamaRoleModels" | "role" | "task">, provider: string): string | null {
  const o = input.modelOverrides[input.role.id] ?? input.modelOverrides[input.task.type] ?? null;
  const fromProject = o && o.startsWith(`${provider}:`) ? o.slice(provider.length + 1) : null;
  const fromRole = provider === "ollama" ? (input.ollamaRoleModels?.[input.role.id] ?? null) : null;
  for (const m of [fromProject, fromRole, input.defaultModels?.[provider] ?? null]) if (m && isValidModelId(m)) return m;
  return null;
}

/**
 * Applies the installation's provider settings to a project's routing input: globally disabled
 * providers are never used; a project that kept the default order follows the installation's order.
 */
export function effectiveProviderPrefs(project: { providerPreferences: string[]; disabledProviders: string[] }, g: GlobalProviderSettings): { preferences: string[]; disabled: string[] } {
  const isDefault = project.providerPreferences.length === DEFAULT_PROVIDER_ORDER.length && project.providerPreferences.every((p, i) => p === DEFAULT_PROVIDER_ORDER[i]);
  const preferences = isDefault && g.order.length ? [...g.order, ...DEFAULT_PROVIDER_ORDER.filter((p) => !g.order.includes(p))] : project.providerPreferences;
  return { preferences, disabled: [...new Set([...project.disabledProviders, ...g.disabled])] };
}

export function routingContext(store: Store) {
  return { cooldowns: store.providerCooldowns(), stats: store.providerStats(), now: Date.now() };
}
