import { useEffect, useRef } from "react";
import { Check } from "lucide-react";
import { PHASES, type Phase, type ProjectStatus } from "@/lib/types";
import { PHASE_LABEL } from "@/lib/status";
import { cn } from "@/lib/utils";

/** REQUIREMENTS → … → DONE with the current phase highlighted in the project's status colour. */
export function PhaseStepper({ phase, status }: { phase: Phase; status: ProjectStatus }) {
  const ref = useRef<HTMLOListElement>(null);
  // The strip scrolls on narrow screens; bring the current phase into view.
  useEffect(() => {
    ref.current?.querySelector('[aria-current="step"]')?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [phase]);
  const idx = PHASES.indexOf(phase);
  const done = status === "completed" || phase === "DONE";
  const currentCls =
    status === "blocked"
      ? "border-red-400 bg-red-500/15 text-red-200"
      : status === "paused"
        ? "border-amber-400 bg-amber-500/15 text-amber-200"
        : status === "running"
          ? "border-sky-400 bg-sky-500/15 text-sky-100"
          : "border-slate-500 bg-slate-500/15 text-slate-200";
  return (
    <ol ref={ref} className="flex items-center gap-0 overflow-x-auto pb-1" aria-label="Workflow phases">
      {PHASES.map((ph, i) => {
        const past = i < idx || done;
        const current = i === idx && !done;
        return (
          <li key={ph} className="flex shrink-0 items-center" aria-current={current ? "step" : undefined}>
            <div
              className={cn(
                "flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[11px] font-medium",
                past && "border-emerald-500/35 bg-emerald-500/8 text-emerald-300",
                current && currentCls,
                !past && !current && "border-border text-subtle",
              )}
            >
              {past ? <Check className="size-3" /> : current ? <span className={cn("size-1.5 rounded-full bg-current", status === "running" && "animate-pulse-soft")} /> : <span className="font-mono text-[9.5px]">{i + 1}</span>}
              {PHASE_LABEL[ph]}
            </div>
            {i < PHASES.length - 1 && <div className={cn("h-px w-4 shrink-0", i < idx || done ? "bg-emerald-500/40" : "bg-border")} />}
          </li>
        );
      })}
    </ol>
  );
}
