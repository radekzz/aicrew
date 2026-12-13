import { AlertCircle, AlertTriangle, CheckCircle2, Info, Lightbulb } from "lucide-react";
import type { StudioEvent } from "@/lib/types";
import { cn, formatAgo, formatDateTime } from "@/lib/utils";
import { Tooltip } from "../ui/tooltip";

const ICON = { info: Info, warn: AlertTriangle, error: AlertCircle, decision: Lightbulb, success: CheckCircle2 } as const;
const COLOR = { info: "text-slate-400", warn: "text-amber-400", error: "text-red-400", decision: "text-violet-400", success: "text-emerald-400" } as const;

export function EventRow({ e, now, showProject, projectName, dense }: { e: StudioEvent; now: number; showProject?: boolean; projectName?: string; dense?: boolean }) {
  const Icon = ICON[e.level] ?? Info;
  return (
    <div className={cn("flex gap-2.5 border-b border-border/60 px-3 last:border-0", dense ? "py-1.5" : "py-2")}>
      <Icon className={cn("mt-0.5 size-3.5 shrink-0", COLOR[e.level] ?? "text-slate-400")} aria-label={e.level} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-[10.5px] text-subtle">{e.type}</span>
          {showProject && projectName && <span className="truncate text-[10.5px] text-sky-300/80">{projectName}</span>}
          <Tooltip content={formatDateTime(e.ts)}>
            <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-subtle">{formatAgo(e.ts, now)}</span>
          </Tooltip>
        </div>
        <p className="mt-0.5 break-words text-[12.5px] leading-snug text-[#cdd6e4]">{e.message}</p>
      </div>
    </div>
  );
}
