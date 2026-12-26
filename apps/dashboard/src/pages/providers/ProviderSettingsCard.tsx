import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, RefreshCw, RotateCcw, Save, SlidersHorizontal, Terminal, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { useAction, useAgents, useProviderSettings, useProviders } from "@/lib/queries";
import { KNOWN_PROVIDERS, type ProviderSettings } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input, Label, FieldHint } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/misc";

/** Same rule as the server (packages/shared/src/provider-settings.ts). The server validates again. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const DEFAULT_ORDER: string[] = [...KNOWN_PROVIDERS];

/** How to connect each built-in provider. Text only: the studio never runs a login or touches credentials. */
export const CONNECT_HINTS: Record<string, { name: string; install: string; login: string; note: string }> = {
  "claude-code": {
    name: "Claude Code",
    install: "npm install -g @anthropic-ai/claude-code",
    login: "claude",
    note: "Run it once in a terminal on the worker machine and sign in with your subscription.",
  },
  codex: { name: "Codex CLI", install: "npm install -g @openai/codex", login: "codex login", note: "Sign in with your ChatGPT account on the worker machine." },
  opencode: {
    name: "OpenCode",
    install: "npm install -g opencode-ai",
    login: "opencode auth login",
    note: "Use a subscription login, never an API key, then start the worker with STUDIO_OPENCODE_SUBSCRIPTION_CONFIRMED=1 (disabled otherwise).",
  },
  ollama: {
    name: "Ollama (local models)",
    install: "https://ollama.com/download",
    login: "ollama pull <model>",
    note: "Start the Ollama server and pull at least one model. No account is needed.",
  },
};

export function ConnectHintsCard() {
  return (
    <Card>
      <CardHeader
        title="Connect your providers"
        icon={<Terminal />}
        description="Workers detect installed and signed-in CLIs automatically. Run these commands yourself on each worker machine, then press Re-detect."
      />
      <ul className="grid grid-cols-1 gap-px bg-border/60 md:grid-cols-2">
        {Object.entries(CONNECT_HINTS).map(([id, h]) => (
          <li key={id} className="bg-surface/90 px-4 py-2.5">
            <div className="flex items-baseline gap-2 text-[12.5px] font-medium">
              {h.name} <span className="font-mono text-[10.5px] text-subtle">{id}</span>
            </div>
            <dl className="mt-1 grid grid-cols-[56px_minmax(0,1fr)] gap-x-2 gap-y-0.5 break-words text-[11.5px]">
              <dt className="text-subtle">install</dt>
              <dd className="select-all font-mono text-muted">{h.install}</dd>
              <dt className="text-subtle">connect</dt>
              <dd className="select-all font-mono text-muted">{h.login}</dd>
            </dl>
            <p className="mt-1 text-[11px] text-subtle">{h.note}</p>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function RedetectButton({ workerId, size = "sm" }: { workerId?: string; size?: "sm" | "xs" }) {
  const action = useAction<void>({
    fn: () => api.post<{ requested: string[] }>("/api/providers/redetect", workerId ? { workerId } : {}),
    success: workerId ? `Re-detect requested for ${workerId}` : "Re-detect requested for all online workers",
    invalidate: [["providers"], ["workers"]],
  });
  return (
    <Button size={size} variant={workerId ? "ghost" : "secondary"} onClick={() => action.mutate()} disabled={action.isPending} aria-label={workerId ? `Re-detect providers on ${workerId}` : "Re-detect providers on all workers"}>
      <RefreshCw className={cn(action.isPending && "animate-spin")} /> {workerId ? "Re-detect" : "Re-detect all"}
    </Button>
  );
}

interface Draft {
  disabled: string[];
  order: string[];
  models: Record<string, string>;
  host: string;
  roleModels: Array<[string, string]>;
}

const toDraft = (s: ProviderSettings): Draft => ({
  disabled: s.disabled,
  order: [...s.order, ...DEFAULT_ORDER.filter((p) => !s.order.includes(p))],
  models: s.models,
  host: s.ollama.host,
  roleModels: Object.entries(s.ollama.roleModels),
});

function validHost(h: string): boolean {
  try {
    const u = new URL(h);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

/** Optional overrides. Everything works without touching this card: detected providers are used as they are. */
export function ProviderSettingsCard() {
  const { data, isLoading } = useProviderSettings();
  const { data: providers } = useProviders();
  const { data: agents } = useAgents();
  const [draft, setDraft] = useState<Draft | null>(null);
  useEffect(() => {
    if (data) setDraft(toDraft(data));
  }, [data]);

  const ollamaModels = useMemo(
    () => [...new Set((providers?.workers ?? []).flatMap((w) => w.providers.filter((p) => p.id === "ollama").flatMap((p) => p.models ?? [])))].sort(),
    [providers],
  );

  const save = useAction<Draft>({
    fn: (d) => {
      const sameAsDefault = d.order.every((p, i) => p === DEFAULT_ORDER[i]);
      const body = {
        disabled: d.disabled,
        order: sameAsDefault ? [] : d.order,
        models: Object.fromEntries(Object.entries(d.models).filter(([, m]) => m.trim()).map(([p, m]) => [p, m.trim()])),
        ollama: { host: d.host.trim(), roleModels: Object.fromEntries(d.roleModels.filter(([r, m]) => r && m.trim()).map(([r, m]) => [r, m.trim()])) },
      };
      return api.put("/api/provider-settings", body);
    },
    success: "Provider settings saved",
    invalidate: [["provider-settings"], ["providers"]],
  });

  if (isLoading || !draft || !data) return <Card><div className="p-4"><Skeleton className="h-40" /></div></Card>;

  const modelErrors = Object.entries(draft.models).filter(([, m]) => m.trim() && !MODEL_ID.test(m.trim())).map(([p]) => p);
  const roleErrors = draft.roleModels.filter(([r, m]) => !r || !MODEL_ID.test(m.trim())).length;
  const hostError = !validHost(draft.host.trim());
  const dupRoles = new Set(draft.roleModels.map(([r]) => r)).size !== draft.roleModels.length;
  const invalid = modelErrors.length > 0 || roleErrors > 0 || hostError || dupRoles;
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(data));
  const allDisabled = DEFAULT_ORDER.every((p) => draft.disabled.includes(p));

  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
  const move = (i: number, dir: -1 | 1) => {
    const order = [...draft.order];
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    set({ order });
  };
  const roleOptions = (agents ?? []).map((a) => ({ value: a.id, label: `${a.role} (${a.id})` }));

  return (
    <Card>
      <CardHeader
        title="Provider settings (optional)"
        icon={<SlidersHorizontal />}
        description="Overrides for this installation, stored in config.json in the studio home. Nothing here is required: detected providers are used automatically. A project's own provider preference wins over the default order."
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={() => setDraft({ disabled: [], order: [...DEFAULT_ORDER], models: {}, host: draft.host, roleModels: [] })} aria-label="Reset overrides">
              <RotateCcw /> Defaults
            </Button>
            <Button size="sm" onClick={() => save.mutate(draft)} disabled={!dirty || invalid || save.isPending}>
              <Save /> Save
            </Button>
          </>
        }
      />
      <div className="space-y-4 p-4">
        <div>
          <Label>Default order and enabled providers</Label>
          <ol className="mt-1.5 divide-y divide-border/60 rounded-md border border-border">
            {draft.order.map((p, i) => {
              const enabled = !draft.disabled.includes(p);
              const model = draft.models[p] ?? "";
              const bad = modelErrors.includes(p);
              return (
                <li key={p} className="flex flex-wrap items-center gap-2 px-3 py-1.5">
                  <span className="w-4 font-mono text-[11px] text-subtle">{i + 1}</span>
                  <Switch
                    checked={enabled}
                    ariaLabel={`${enabled ? "Disable" : "Enable"} ${p}`}
                    onCheckedChange={(v) => set({ disabled: v ? draft.disabled.filter((x) => x !== p) : [...draft.disabled, p] })}
                  />
                  <span className={cn("w-28 font-mono text-[12.5px]", !enabled && "text-subtle line-through")}>{p}</span>
                  <Input
                    value={model}
                    onChange={(e) => set({ models: { ...draft.models, [p]: e.target.value } })}
                    placeholder={p === "ollama" ? "default model (e.g. qwen2.5-coder:14b)" : "default model (CLI default)"}
                    aria-label={`Default model for ${p}`}
                    aria-invalid={bad}
                    className={cn("h-7 min-w-48 flex-1 font-mono text-[12px]", bad && "border-red-500/60")}
                    list={p === "ollama" ? "ollama-models" : undefined}
                  />
                  <Button size="icon-sm" variant="ghost" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${p} up`}>
                    <ArrowUp />
                  </Button>
                  <Button size="icon-sm" variant="ghost" onClick={() => move(i, 1)} disabled={i === draft.order.length - 1} aria-label={`Move ${p} down`}>
                    <ArrowDown />
                  </Button>
                </li>
              );
            })}
          </ol>
          <datalist id="ollama-models">
            {ollamaModels.map((m) => <option key={m} value={m} />)}
          </datalist>
          <FieldHint>
            Model ids are passed to the CLI as a separate argument; letters, digits and . _ : / @ + - only. Leave empty to use the CLI's own default. A project or role override still wins.
          </FieldHint>
          {modelErrors.length > 0 && <p className="mt-1 text-[11px] text-red-300">Invalid model id for {modelErrors.join(", ")}.</p>}
          {allDisabled && <p className="mt-1 text-[11px] text-amber-300">All providers are disabled: no task will be scheduled until one is enabled.</p>}
        </div>

        <div>
          <Label htmlFor="ollama-host">Ollama host</Label>
          <Input
            id="ollama-host"
            value={draft.host}
            onChange={(e) => set({ host: e.target.value })}
            aria-invalid={hostError}
            className={cn("mt-1 h-7 font-mono text-[12px]", hostError && "border-red-500/60")}
          />
          <FieldHint>
            {data.ollamaHostFromEnv
              ? "OLLAMA_HOST is set in the environment and takes precedence on workers that have it."
              : "Used by workers on this machine (they read it when they re-detect). Remote workers use their own config.json."}
          </FieldHint>
          {hostError && <p className="mt-1 text-[11px] text-red-300">Use an http(s) URL without credentials, query or fragment.</p>}
        </div>

        <div>
          <div className="flex items-center justify-between">
            <Label>Ollama model per role</Label>
            <Button size="xs" variant="ghost" onClick={() => set({ roleModels: [...draft.roleModels, ["", ""]] })} disabled={!roleOptions.length}>
              <Plus /> Add
            </Button>
          </div>
          {draft.roleModels.length === 0 ? (
            <p className="mt-1 text-[11.5px] text-subtle">No role-specific Ollama models. The default model above (or Ollama's) is used.</p>
          ) : (
            <ul className="mt-1.5 space-y-1.5">
              {draft.roleModels.map(([role, model], i) => (
                <li key={i} className="flex items-center gap-2">
                  <Select
                    value={role}
                    onValueChange={(v) => set({ roleModels: draft.roleModels.map((r, j) => (j === i ? [v, r[1]] : r)) })}
                    options={roleOptions}
                    placeholder="Role"
                    ariaLabel="Role"
                    className="h-7 w-32 sm:w-64"
                  />
                  <Input
                    value={model}
                    onChange={(e) => set({ roleModels: draft.roleModels.map((r, j) => (j === i ? [r[0], e.target.value] : r)) })}
                    placeholder="model"
                    aria-label="Ollama model"
                    list="ollama-models"
                    className="h-7 min-w-0 flex-1 font-mono text-[12px]"
                  />
                  <Button size="icon-sm" variant="ghost" onClick={() => set({ roleModels: draft.roleModels.filter((_, j) => j !== i) })} aria-label="Remove role model">
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {(roleErrors > 0 || dupRoles) && <p className="mt-1 text-[11px] text-red-300">Each row needs a role (once) and a valid model id.</p>}
        </div>
      </div>
    </Card>
  );
}
