import { useMemo, type ReactNode } from "react";
import { AlertTriangle, Bot, GitMerge, Lightbulb, LifeBuoy, Network, Server, Timer } from "lucide-react";
import type { ProjectBundle, StudioEvent } from "@/lib/types";
import { useWorkers } from "@/lib/queries";
import { cn, formatAgo, formatDuration, useNow } from "@/lib/utils";
import { TONE_CLASSES, toneOf } from "@/lib/status";
import { Card, CardHeader } from "@/components/ui/card";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
import { EventRow } from "@/components/shared/EventRow";
import { WorkflowGraph } from "@/features/lazy";
import { ExecutionTimeline } from "./ExecutionTimeline";
import { InputsPanel } from "./ProjectInputs";

function Panel({ title, icon, count, children, empty, emptyText }: { title: string; icon: ReactNode; count?: number; children: ReactNode; empty: boolean; emptyText: string }) {
  return (
    <Card className="flex max-h-80 min-h-44 flex-col">
      <CardHeader title={title} icon={icon} actions={count !== undefined && <span className="font-mono text-[11px] text-subtle">{count}</span>} />
      <div className="min-h-0 flex-1 overflow-y-auto">{empty ? <EmptyState compact title={emptyText} /> : children}</div>
    </Card>
  );
}

export function MissionControl({ data, onOpenTask, selectedTask }: { data: ProjectBundle; onOpenTask: (id: string) => void; selectedTask: string | null }) {
  const now = useNow(1000);
  const { data: workers } = useWorkers();
  const { tasks, executions, events } = data;
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const running = executions.filter((e) => e.status === "running");

  const decisions = events.filter((e) => e.level === "decision");
  const failures: Array<{ kind: "exec"; ts: number; node: ReactNode } | { kind: "event"; ts: number; node: ReactNode }> = [
    ...executions
      .filter((e) => e.status === "failed" || e.status === "lost")
      .map((e) => ({
        kind: "exec" as const,
        ts: e.endedAt ?? e.startedAt,
        node: (
          <button key={`x-${e.id}`} type="button" onClick={() => onOpenTask(e.taskId)} className="flex w-full gap-2.5 border-b border-border/60 px-3 py-2 text-left last:border-0 hover:bg-surface-2/60 cursor-pointer">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-red-400" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="font-mono text-[10.5px] text-subtle">{taskById.get(e.taskId)?.key ?? e.taskType} · attempt {e.attempt}</span>
                <span className="ml-auto text-[10.5px] text-subtle">{formatAgo(e.endedAt ?? e.startedAt, now)}</span>
              </div>
              <div className="text-[12.5px] text-[#cdd6e4]">
                <span className="font-mono text-red-300">{e.failureClass ?? e.status}</span> on {e.provider ?? "system"} @ {e.workerId}
              </div>
              {e.error && <div className="line-clamp-2 text-[11px] text-muted">{e.error}</div>}
            </div>
          </button>
        ),
      })),
    ...events
      .filter((e) => e.type === "task.retry" || e.type === "task.blocked")
      .map((e) => ({ kind: "event" as const, ts: e.ts, node: <EventRow key={`e-${e.id}`} e={e} now={now} dense /> })),
  ].sort((a, b) => b.ts - a.ts);

  const recovery = events.filter((e) => e.type.startsWith("recovery.") || e.type === "provider.fallback" || e.type === "studio.recovered");
  const integrateTasks = tasks.filter((t) => t.type === "integrate");
  const integrationEvents = events.filter((e) => e.type.startsWith("integration."));

  const projectWorkers = useMemo(() => {
    const ids = new Set(executions.map((e) => e.workerId));
    return (workers ?? []).filter((w) => w.status !== "offline" || ids.has(w.id));
  }, [workers, executions]);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 2xl:grid-cols-[1fr_360px] xl:grid-cols-[1fr_320px]">
        <Card className="min-w-0 overflow-hidden">
          <CardHeader
            title="Live workflow graph"
            icon={<Network />}
            description="Tasks coloured by status; solid edges are dependencies, dashed edges review / integration / repair links. Click a node for details."
            actions={<Legend />}
          />
          {tasks.length ? (
            <div className="grid-bg">
              <WorkflowGraph tasks={tasks} executions={executions} selectedId={selectedTask} onSelect={onOpenTask} height={460} />
            </div>
          ) : (
            <EmptyState
              icon={<Network />}
              title="No tasks yet"
              description={data.project.status === "draft" ? "Start the project to create the bootstrap and analysis tasks." : "The planner has not produced tasks yet."}
            />
          )}
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          <Card className="flex max-h-[260px] flex-col">
            <CardHeader title="Agent activity" icon={<Bot />} actions={<span className="font-mono text-[11px] text-subtle">{running.length} running</span>} />
            <div className="min-h-0 flex-1 overflow-y-auto">
              {running.length ? (
                running.map((e) => {
                  const t = taskById.get(e.taskId);
                  return (
                    <button key={e.id} type="button" onClick={() => onOpenTask(e.taskId)} className="flex w-full items-center gap-2.5 border-b border-border/60 px-3 py-2 text-left last:border-0 hover:bg-surface-2/60 cursor-pointer">
                      <span className="size-2 shrink-0 animate-pulse-soft rounded-full bg-sky-400" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px]">{t?.title ?? e.taskType}</div>
                        <div className="truncate font-mono text-[10.5px] text-subtle">{e.role ?? e.taskType} · {e.provider ?? "system"} · {e.workerId}</div>
                      </div>
                      <span className="font-mono text-[11px] tabular-nums text-sky-300">{formatDuration(now - e.startedAt)}</span>
                    </button>
                  );
                })
              ) : (
                <EmptyState compact icon={<Bot />} title="No agent is running" description={tasks.some((t) => t.status === "READY") ? "Ready tasks are waiting for a worker with a free slot and an available provider." : undefined} />
              )}
            </div>
          </Card>
          <Card className="flex max-h-[184px] flex-col">
            <CardHeader title="Active workers" icon={<Server />} />
            <div className="min-h-0 flex-1 overflow-y-auto">
              {projectWorkers.length ? (
                projectWorkers.map((w) => {
                  const mine = running.filter((e) => e.workerId === w.id).length;
                  return (
                    <div key={w.id} className="flex items-center gap-2.5 border-b border-border/60 px-3 py-1.5 last:border-0">
                      <span className={cn("size-2 rounded-full", TONE_CLASSES[toneOf(w.status)].dot)} />
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{w.name ?? w.id}</span>
                      <span className="text-[10.5px] text-subtle" title={w.lightSlots ? "light slots run input triage and replans on top of the limit" : undefined}>{mine}/{w.maxConcurrent}{w.maxConcurrent > 0 && w.lightSlots ? ` +${w.lightSlots} light` : ""} slots</span>
                      <StatusBadge status={w.status} />
                    </div>
                  );
                })
              ) : (
                <EmptyState compact icon={<Server />} title="No worker online" description="Start one with `pnpm worker:start`." />
              )}
            </div>
          </Card>
        </div>
      </div>

      <Card>
        <CardHeader title="Execution timeline" icon={<Timer />} description="Every agent and system execution, grouped by worker" actions={<span className="font-mono text-[11px] text-subtle">{executions.length} executions</span>} />
        <div className="overflow-x-auto p-4">
          {executions.length ? (
            <ExecutionTimeline executions={executions} tasks={tasks} now={now} onOpenTask={onOpenTask} />
          ) : (
            <EmptyState compact icon={<Timer />} title="No executions yet" description="Bars appear here as soon as a worker leases the first task." />
          )}
        </div>
      </Card>

      <InputsPanel data={data} onOpenTask={onOpenTask} />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Current decisions" icon={<Lightbulb />} count={decisions.length} empty={!decisions.length} emptyText="No decisions recorded yet">
          {decisions.map((e) => <EventRow key={e.id} e={e} now={now} dense />)}
        </Panel>
        <Panel title="Recent failures" icon={<AlertTriangle />} count={failures.length} empty={!failures.length} emptyText="No failures - all good">
          {failures.slice(0, 40).map((f) => f.node)}
        </Panel>
        <Panel title="Recovery actions" icon={<LifeBuoy />} count={recovery.length} empty={!recovery.length} emptyText="No recovery actions were needed">
          {recovery.map((e) => <EventRow key={e.id} e={e} now={now} dense />)}
        </Panel>
        <Panel title="Integration status" icon={<GitMerge />} count={integrateTasks.length} empty={!integrateTasks.length && !integrationEvents.length} emptyText="Nothing integrated yet">
          {integrateTasks.map((t) => {
            const target = typeof t.input?.targetTaskId === "string" ? taskById.get(t.input.targetTaskId) : undefined;
            return (
              <button key={t.id} type="button" onClick={() => onOpenTask(t.id)} className="flex w-full items-center gap-2 border-b border-border/60 px-3 py-1.5 text-left hover:bg-surface-2/60 cursor-pointer">
                <GitMerge className="size-3.5 text-subtle" />
                <span className="min-w-0 flex-1 truncate text-[12.5px]">{target ? target.title : t.title}</span>
                {t.commitSha && <Chip>{t.commitSha.slice(0, 8)}</Chip>}
                <StatusBadge status={t.status} />
              </button>
            );
          })}
          {integrationEvents.map((e: StudioEvent) => <EventRow key={e.id} e={e} now={now} dense />)}
        </Panel>
      </div>
    </div>
  );
}

function Legend() {
  const items: Array<[string, string]> = [
    ["running", "RUNNING"],
    ["review", "REVIEW_REQUIRED"],
    ["retrying", "RETRYING"],
    ["done", "COMPLETED"],
    ["blocked", "BLOCKED"],
    ["waiting", "PENDING"],
  ];
  return (
    <div className="hidden items-center gap-2.5 lg:flex">
      {items.map(([l, s]) => (
        <span key={l} className="flex items-center gap-1 text-[10.5px] text-muted">
          <span className={cn("size-2 rounded-sm", TONE_CLASSES[toneOf(s)].dot)} />
          {l}
        </span>
      ))}
    </div>
  );
}
