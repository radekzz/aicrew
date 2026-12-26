import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";

const DESCRIPTIONS: Record<string, string> = {
  "claude-code": "Claude Code CLI (subscription)",
  codex: "OpenAI Codex CLI (subscription)",
  opencode: "OpenCode CLI",
  ollama: "Local models via Ollama",
};

/** Ordered provider preference list with per-provider disable toggles. */
export function ProviderOrderEditor({ order, disabled, onChange }: { order: string[]; disabled: string[]; onChange: (order: string[], disabled: string[]) => void }) {
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= order.length) return;
    const next = [...order];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next, disabled);
  };
  return (
    <ol className="divide-y divide-border overflow-hidden rounded-md border border-border-strong">
      {order.map((p, i) => {
        const off = disabled.includes(p);
        return (
          <li key={p} className={cn("flex items-center gap-3 bg-[#0a101b] px-3 py-2", off && "opacity-55")}>
            <span className="w-4 font-mono text-[11px] text-subtle">{i + 1}</span>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-[12.5px]">{p}</div>
              <div className="text-[11px] text-muted">{DESCRIPTIONS[p] ?? "Plugin provider"}</div>
            </div>
            <Button variant="ghost" size="icon-sm" aria-label={`Move ${p} up`} disabled={i === 0} onClick={() => move(i, -1)}>
              <ArrowUp />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label={`Move ${p} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}>
              <ArrowDown />
            </Button>
            <div className="flex items-center gap-1.5 pl-1">
              <span className="w-12 text-right text-[11px] text-muted max-sm:hidden">{off ? "disabled" : "enabled"}</span>
              <Switch
                ariaLabel={`Enable ${p}`}
                checked={!off}
                onCheckedChange={(on) => onChange(order, on ? disabled.filter((x) => x !== p) : [...disabled, p])}
              />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
