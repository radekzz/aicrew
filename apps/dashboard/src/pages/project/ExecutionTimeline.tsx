import { useMemo } from "react";
import type { Execution, Task } from "@/lib/types";
import { TONE_CLASSES, toneOf } from "@/lib/status";
import { cn, formatDuration, formatTime } from "@/lib/utils";
import { Tooltip } from "@/components/ui/tooltip";

/** Executions as horizontal bars over time, one lane group per worker. */
export function ExecutionTimeline({ executions, tasks, now, onOpenTask }: { executions: Execution[]; tasks: Task[]; now: number; onOpenTask: (id: string) => void }) {
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const { lanes, start, end } = useMemo(() => {
    const ex = [...executions].sort((a, b) => a.startedAt - b.startedAt);
    const start = ex.length ? ex[0].startedAt : now;
    const end = Math.max(now, ...ex.map((e) => e.endedAt ?? now));
    // Pack each worker's executions into non-overlapping rows.
    const byWorker = new Map<string, Execution[][]>();
    for (const e of ex) {
      const rows = byWorker.get(e.workerId) ?? [];
      const endOf = (x: Execution) => x.endedAt ?? now;
      const row = rows.find((r) => endOf(r[r.length - 1]) <= e.startedAt);
      if (row) row.push(e);
      else rows.push([e]);
      byWorker.set(e.workerId, rows);
    }
    return { lanes: [...byWorker.entries()], start, end };
  }, [executions, now]);

  const span = Math.max(end - start, 60_000);
  const ticks = 6;
  const pos = (t: number) => ((t - start) / span) * 100;

  return (
    <div className="min-w-[640px] sm:min-w-0">
      <div className="relative ml-32 h-5 border-b border-border text-[10px] text-subtle">
        {Array.from({ length: ticks + 1 }, (_, i) => (
          <span key={i} className="absolute -translate-x-1/2 font-mono tabular-nums" style={{ left: `${(i / ticks) * 100}%` }}>
            {i === 0 ? "" : span < 10 * 60_000 ? formatTime(start + (span * i) / ticks) : formatTime(start + (span * i) / ticks).slice(0, 5)}
          </span>
        ))}
      </div>
      <div className="space-y-1.5 pt-2">
        {lanes.map(([worker, rows]) => (
          <div key={worker} className="flex gap-2">
            <div className="w-30 shrink-0 truncate pt-1 font-mono text-[11px] text-muted" title={worker}>{worker}</div>
            <div className="relative flex-1 space-y-1 rounded bg-surface-2/40 py-1">
              {Array.from({ length: ticks - 1 }, (_, i) => (
                <span key={i} className="absolute inset-y-0 w-px bg-border/50" style={{ left: `${((i + 1) / ticks) * 100}%` }} />
              ))}
              {rows.map((row, ri) => (
                <div key={ri} className="relative h-5">
                  {row.map((e) => {
                    const left = pos(e.startedAt);
                    const width = Math.max(0.6, pos(e.endedAt ?? now) - left);
                    const t = taskById.get(e.taskId);
                    const tone = toneOf(e.status);
                    return (
                      <Tooltip
                        key={e.id}
                        content={
                          <div className="space-y-0.5">
                            <div className="font-medium">{t?.title ?? e.taskId}</div>
                            <div className="text-muted">
                              {t?.key} · {e.role ?? e.taskType} · attempt {e.attempt}
                            </div>
                            <div className="text-muted">
                              {e.provider ?? "system"} · {e.status} · {formatDuration(e.durationMs ?? now - e.startedAt)}
                            </div>
                            {e.failureClass && <div className="text-red-300">{e.failureClass}</div>}
                            {e.error && <div className="max-w-80 line-clamp-3 text-[11px] text-muted">{e.error}</div>}
                          </div>
                        }
                      >
                        <button
                          type="button"
                          onClick={() => onOpenTask(e.taskId)}
                          aria-label={`${t?.key ?? e.taskId} ${e.status}`}
                          className={cn(
                            "absolute inset-y-0 flex items-center overflow-hidden rounded-sm px-1 text-[10px] font-medium text-slate-950/90 hover:brightness-110 cursor-pointer",
                            TONE_CLASSES[tone].bar,
                            e.status === "running" && "animate-pulse-soft",
                          )}
                          style={{ left: `${left}%`, width: `${width}%` }}
                        >
                          <span className="truncate">{t?.key ?? e.taskType}</span>
                        </button>
                      </Tooltip>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
