import { useMemo, useState } from "react";
import { Columns3, KanbanSquare, Network, Search } from "lucide-react";
import type { ProjectBundle, Task, TaskStatus } from "@/lib/types";
import { TONE_CLASSES, toneOf, statusLabel } from "@/lib/status";
import { cn, formatDuration, useNow } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Chip } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
import { Segmented } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { WorkflowGraph } from "@/features/lazy";
import { TaskActions } from "./TaskDrawer";

const COLUMNS: Array<{ status: TaskStatus; label?: string; include?: TaskStatus[] }> = [
  { status: "PENDING" },
  { status: "READY" },
  { status: "QUEUED" },
  { status: "RUNNING" },
  { status: "REVIEW_REQUIRED", label: "review" },
  { status: "TESTING" },
  { status: "RETRYING" },
  { status: "BLOCKED", label: "blocked / failed", include: ["FAILED"] },
  { status: "COMPLETED" },
  { status: "CANCELLED" },
];

export function TaskBoard({ data, onOpenTask, selectedTask }: { data: ProjectBundle; onOpenTask: (id: string) => void; selectedTask: string | null }) {
  const [view, setView] = useState<"kanban" | "graph">("kanban");
  const [q, setQ] = useState("");
  const [interventions, setInterventions] = useState(false);
  const [hideEmpty, setHideEmpty] = useState(false);
  const now = useNow(1000);
  const runningByTask = useMemo(() => new Map(data.executions.filter((e) => e.status === "running").map((e) => [e.taskId, e])), [data.executions]);

  const tasks = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return data.tasks;
    return data.tasks.filter((t) => [t.key, t.title, t.type, t.role ?? "", t.description].some((f) => f.toLowerCase().includes(s)));
  }, [data.tasks, q]);

  if (!data.tasks.length)
    return (
      <Card>
        <EmptyState icon={<KanbanSquare />} title="No tasks yet" description={data.project.status === "draft" ? "Start the project to create the first tasks." : "The planner has not created tasks yet."} />
      </Card>
    );

  const columns = COLUMNS.map((c) => ({ ...c, tasks: tasks.filter((t) => t.status === c.status || c.include?.includes(t.status)).sort((a, b) => b.priority - a.priority) })).filter((c) => !hideEmpty || c.tasks.length);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Segmented
          ariaLabel="Board view"
          value={view}
          onChange={setView}
          options={[
            { value: "kanban", label: <><Columns3 /> Kanban</> },
            { value: "graph", label: <><Network /> Dependency graph</> },
          ]}
        />
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter tasks…" aria-label="Filter tasks" className="pl-8" />
        </div>
        {view === "kanban" && (
          <label className="flex items-center gap-2 text-xs text-muted">
            <Switch checked={hideEmpty} onCheckedChange={setHideEmpty} ariaLabel="Hide empty columns" /> Hide empty columns
          </label>
        )}
        <label className="flex items-center gap-2 text-xs sm:ml-auto text-muted">
          <Switch checked={interventions} onCheckedChange={setInterventions} ariaLabel="Show manual interventions" />
          Manual intervention
        </label>
      </div>

      {view === "graph" ? (
        <Card className="grid-bg overflow-hidden">
          <WorkflowGraph tasks={tasks} executions={data.executions} selectedId={selectedTask} onSelect={onOpenTask} height="max(320px, calc(100dvh - 320px))" />
        </Card>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-3 max-sm:snap-x">
          {columns.map((c) => {
            const tone = toneOf(c.status);
            return (
              <section key={c.status} aria-label={statusLabel(c.status)} className="flex max-h-[max(20rem,calc(100dvh-300px))] w-[min(17rem,78vw)] shrink-0 snap-start sm:w-60 flex-col rounded-lg border border-border bg-surface/60">
                <header className="flex items-center gap-2 border-b border-border px-3 py-2">
                  <span className={cn("size-2 rounded-full", TONE_CLASSES[tone].dot)} />
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#c9d4e5]">{c.label ?? statusLabel(c.status)}</span>
                  <span className="ml-auto rounded bg-surface-3 px-1.5 font-mono text-[10.5px] text-muted">{c.tasks.length}</span>
                </header>
                <div className="min-h-16 flex-1 space-y-2 overflow-y-auto p-2">
                  {c.tasks.map((t) => <TaskCard key={t.id} t={t} onOpen={onOpenTask} interventions={interventions} runningSince={runningByTask.get(t.id)?.startedAt} now={now} />)}
                  {!c.tasks.length && <div className="py-4 text-center text-[11px] text-subtle">empty</div>}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TaskCard({ t, onOpen, interventions, runningSince, now }: { t: Task; onOpen: (id: string) => void; interventions: boolean; runningSince?: number; now: number }) {
  const tone = toneOf(t.status);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`Open task ${t.key}: ${t.title} (${statusLabel(t.status)})`}
      onClick={() => onOpen(t.id)}
      onKeyDown={(e) => e.key === "Enter" && onOpen(t.id)}
      className={cn("cursor-pointer rounded-md border border-border bg-[#0d1422] p-2.5 transition-colors hover:border-border-strong hover:bg-surface-2", t.status === "RUNNING" && `ring-1 ${TONE_CLASSES[tone].ring}`)}
    >
      <div className="flex items-center gap-1.5">
        <span className="truncate font-mono text-[10px] text-subtle">{t.key}</span>
        {t.status === "FAILED" && <span className="rounded bg-red-500/15 px-1 text-[9.5px] font-semibold uppercase text-red-300">failed</span>}
        {runningSince && <span className="ml-auto font-mono text-[10px] text-sky-300">{formatDuration(now - runningSince)}</span>}
      </div>
      <div className="mt-0.5 line-clamp-2 text-[12.5px] font-medium leading-snug">{t.title}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Chip>{t.type}</Chip>
        {t.role && <Chip className="max-w-full truncate">{t.role}</Chip>}
        {t.attempts > 0 && <span className={cn("text-[10px]", t.attempts >= t.maxAttempts ? "text-red-300" : "text-subtle")}>try {t.attempts}/{t.maxAttempts}</span>}
        {t.lastProvider && <span className="text-[10px] text-subtle">· {t.lastProvider}</span>}
      </div>
      {t.blockedReason && <p className="mt-1.5 line-clamp-2 text-[11px] text-red-300">{t.blockedReason}</p>}
      {interventions && (
        <div className="mt-2 border-t border-border/70 pt-2">
          <TaskActions task={t} />
        </div>
      )}
    </div>
  );
}
