import { TONE_CLASSES, toneOf, statusLabel } from "@/lib/status";
import { cn } from "@/lib/utils";
import { Tooltip } from "../ui/tooltip";

export function GateChips({ gates, max = 13 }: { gates: Array<{ gate: string; status: string }>; max?: number }) {
  if (!gates.length) return <span className="text-[11px] text-subtle">No quality gates run yet</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {gates.slice(0, max).map((g) => {
        const tone = toneOf(g.status);
        return (
          <Tooltip key={g.gate} content={`${g.gate.replace(/_/g, " ")}: ${statusLabel(g.status)}`}>
            <span className={cn("inline-flex h-5 items-center gap-1 rounded border px-1.5 text-[10.5px] font-medium", TONE_CLASSES[tone].badge)}>
              <span className={cn("size-1.5 rounded-full", TONE_CLASSES[tone].dot)} />
              {g.gate.replace(/_/g, " ")}
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
}
