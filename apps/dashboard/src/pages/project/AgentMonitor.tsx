import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Bot, ExternalLink, Terminal } from "lucide-react";
import type { Execution, ProjectBundle } from "@/lib/types";
import { cn, formatDateTime, formatDuration, formatNumber, useNow } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/card";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/tabs";
import { LogTerminal } from "@/features/lazy";

export function AgentMonitor({ data, onOpenTask }: { data: ProjectBundle; onOpenTask: (id: string) => void }) {
  const now = useNow(1000);
  const [params, setParams] = useSearchParams();
  const [filter, setFilter] = useState<"all" | "running" | "failed">("all");
  const taskById = useMemo(() => new Map(data.tasks.map((t) => [t.id, t])), [data.tasks]);
  const execs = data.executions;
  const shown = execs.filter((e) => (filter === "running" ? e.status === "running" : filter === "failed" ? e.status === "failed" || e.status === "lost" : true));
  const selectedId = params.get("exec") ?? (execs.find((e) => e.status === "running") ?? execs[0])?.id ?? null;
  const selected = execs.find((e) => e.id === selectedId) ?? null;
  const detailRef = useRef<HTMLDivElement>(null);
  const select = (id: string) => {
    const p = new URLSearchParams(params);
    p.set("exec", id);
    setParams(p, { replace: true });
    // Stacked layout: the log is below the list, so take the user there.
    if (!window.matchMedia("(min-width: 80rem)").matches) detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const attempts = selected ? execs.filter((e) => e.taskId === selected.taskId).sort((a, b) => a.attempt - b.attempt || a.startedAt - b.startedAt) : [];
  const dur = (e: Execution) => e.durationMs ?? (e.status === "running" ? now - e.startedAt : null);

  if (!execs.length)
    return (
      <Card>
        <EmptyState
          icon={<Bot />}
          title="No agent executions yet"
          description={
            data.tasks.some((t) => t.status === "READY")
              ? "Tasks are READY and waiting for a worker. Connect a worker with at least one available provider to start execution."
              : "Executions appear here when workers lease tasks."
          }
        />
      </Card>
    );

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(460px,1fr)_minmax(0,1.25fr)]">
      <Card className="flex max-h-[420px] xl:max-h-[calc(100vh-280px)] xl:min-h-[420px] flex-col">
        <CardHeader
          title="Executions"
          icon={<Bot />}
          actions={
            <Segmented
              ariaLabel="Filter executions"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: `All ${execs.length}` },
                { value: "running", label: `Running ${execs.filter((e) => e.status === "running").length}` },
                { value: "failed", label: "Failed" },
              ]}
            />
          }
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <table className="stack-table w-full text-[12px]">
            <thead className="sticky top-0 z-10 bg-surface text-[10.5px] uppercase tracking-wide text-subtle">
              <tr className="border-b border-border">
                <th className="px-3 py-1.5 text-left font-medium">Role / task</th>
                <th className="px-2 py-1.5 text-left font-medium">Provider</th>
                <th className="px-2 py-1.5 text-left font-medium">Worker</th>
                <th className="px-2 py-1.5 text-left font-medium">Status</th>
                <th className="px-3 py-1.5 text-right font-medium">Time</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => {
                const t = taskById.get(e.taskId);
                const active = e.id === selectedId;
                return (
                  <tr
                    key={e.id}
                    onClick={() => select(e.id)}
                    onKeyDown={(ev) => ev.key === "Enter" && select(e.id)}
                    tabIndex={0}
                    aria-selected={active}
                    className={cn("cursor-pointer border-b border-border/60 align-top hover:bg-surface-2/60", active && "bg-sky-500/8 shadow-[inset_2px_0_0_0_#38bdf8]")}
                  >
                    <td className="stack-main max-w-56 px-3 py-1.5">
                      <div className="truncate font-medium">{e.role ?? e.taskType}</div>
                      <div className="truncate font-mono text-[10.5px] text-subtle">{t?.key ?? e.taskId} · #{e.attempt}</div>
                    </td>
                    <td className="px-2 py-1.5 font-mono text-[11px]">
                      {e.provider ?? <span className="text-subtle">system</span>}
                      {e.model && <div className="max-w-28 truncate text-[10px] text-subtle">{e.model}</div>}
                    </td>
                    <td className="max-w-24 truncate px-2 py-1.5 font-mono text-[11px] text-muted">{e.workerId}</td>
                    <td className="px-2 py-1.5"><StatusBadge status={e.status} /></td>
                    <td className={cn("px-3 py-1.5 text-right font-mono text-[11px] tabular-nums", e.status === "running" && "text-sky-300")}>{formatDuration(dur(e))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!shown.length && <EmptyState compact title="No executions match this filter" />}
        </div>
      </Card>

      <div ref={detailRef} className="flex min-w-0 scroll-mt-4 flex-col gap-4">
        {selected ? (
          <>
            <Card className="flex h-[480px] flex-col">
              <CardHeader
                icon={<Terminal />}
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    {taskById.get(selected.taskId)?.title ?? selected.taskType}
                    <StatusBadge status={selected.status} />
                  </span>
                }
                description={
                  <span className="font-mono">
                    {selected.role ?? selected.taskType} · {selected.provider ?? "system"}
                    {selected.model ? `/${selected.model}` : ""} · {selected.workerId} · attempt {selected.attempt} · {formatDuration(dur(selected))}
                  </span>
                }
                actions={
                  <Button size="xs" variant="ghost" onClick={() => onOpenTask(selected.taskId)}>
                    <ExternalLink /> Task
                  </Button>
                }
              />
              <div className="min-h-0 flex-1 p-2">
                <LogTerminal key={selected.id} executionId={selected.id} running={selected.status === "running"} />
              </div>
              <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-1.5 text-[10.5px] text-subtle">
                <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-[#cfd8e6]" />stdout</span>
                <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-red-400" />stderr</span>
                <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-cyan-400" />tool actions</span>
                <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-slate-600" />system</span>
                {selected.usage && (
                  <span className="ml-auto font-mono">
                    tokens in {formatNumber(selected.usage.inputTokens)} · out {formatNumber(selected.usage.outputTokens)}
                    {selected.usage.cachedInputTokens ? ` · cached ${formatNumber(selected.usage.cachedInputTokens)}` : ""}
                  </span>
                )}
              </div>
            </Card>
            {(selected.error || selected.summary) && (
              <Card className={cn("px-4 py-3 text-[12.5px]", selected.error && "border-red-500/30")}>
                {selected.summary && <p className="text-[#cdd6e4]"><span className="text-muted">Summary: </span>{selected.summary}</p>}
                {selected.error && (
                  <p className="mt-1 whitespace-pre-wrap text-red-200">
                    <span className="font-mono text-red-300">{selected.failureClass ?? "error"}: </span>
                    {selected.error}
                  </p>
                )}
              </Card>
            )}
            <Card>
              <CardHeader title="Attempt history" description={`All executions of ${taskById.get(selected.taskId)?.key ?? "this task"}`} />
              <ol className="divide-y divide-border/60">
                {attempts.map((e) => (
                  <li key={e.id}>
                    <button type="button" onClick={() => select(e.id)} className={cn("flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-left hover:bg-surface-2/60 cursor-pointer", e.id === selected.id && "bg-sky-500/8")}>
                      <span className="w-14 font-mono text-[11px] text-muted">#{e.attempt}</span>
                      <StatusBadge status={e.status} />
                      <Chip>{e.provider ?? "system"}</Chip>
                      <span className="font-mono text-[11px] text-muted">{e.workerId}</span>
                      {e.failureClass && <span className="font-mono text-[11px] text-red-300">{e.failureClass}</span>}
                      <span className="ml-auto text-[11px] text-subtle">{formatDateTime(e.startedAt)}</span>
                      <span className="w-16 text-right font-mono text-[11px] tabular-nums">{formatDuration(dur(e))}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </Card>
          </>
        ) : (
          <Card>
            <EmptyState icon={<Terminal />} title="Select an execution to stream its logs" />
          </Card>
        )}
      </div>
    </div>
  );
}
