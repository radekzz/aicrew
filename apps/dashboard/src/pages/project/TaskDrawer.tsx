import type { ReactNode } from "react";
import { AlertOctagon, Ban, CheckSquare, Loader2, RotateCcw } from "lucide-react";
import type { ProjectBundle, Task } from "@/lib/types";
import { api } from "@/lib/api";
import { useAction } from "@/lib/queries";
import { formatDateTime, formatDuration, useNow } from "@/lib/utils";
import { Sheet } from "@/components/ui/dialog";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, JsonBlock } from "@/components/ui/misc";

export function TaskActions({ task, size = "xs" }: { task: Task; size?: "xs" | "sm" }) {
  const key = [["project", task.projectId]];
  const retry = useAction({ fn: () => api.post(`/api/tasks/${task.id}/retry`), success: `${task.key} re-queued`, invalidate: key });
  const cancel = useAction({ fn: () => api.post(`/api/tasks/${task.id}/cancel`), success: `${task.key} cancelled`, invalidate: key });
  // A planning task superseded by a replan can never apply its plan; the API refuses to retry it.
  const canRetry = ["BLOCKED", "FAILED", "CANCELLED"].includes(task.status) && !(task.type === "planning" && task.input?.supersededBy);
  const canCancel = !["COMPLETED", "CANCELLED", "BLOCKED"].includes(task.status);
  if (!canRetry && !canCancel) return null;
  return (
    <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
      {canRetry && (
        <Button size={size} variant="secondary" onClick={() => retry.mutate()} disabled={retry.isPending} aria-label={`Retry ${task.key}`}>
          {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCcw />} Retry
        </Button>
      )}
      {canCancel && (
        <Button size={size} variant="ghost" onClick={() => cancel.mutate()} disabled={cancel.isPending} aria-label={`Cancel ${task.key}`}>
          {cancel.isPending ? <Loader2 className="animate-spin" /> : <Ban />} Cancel
        </Button>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-b border-border px-5 py-4 last:border-0">
      <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">{title}</h4>
      {children}
    </section>
  );
}

export function TaskDrawer({ data, taskId, onClose }: { data: ProjectBundle; taskId: string | null; onClose: () => void }) {
  const task = taskId ? data.tasks.find((t) => t.id === taskId || t.key === taskId) : undefined;
  const now = useNow(1000);
  const execs = task ? data.executions.filter((e) => e.taskId === task.id).sort((a, b) => b.startedAt - a.startedAt) : [];
  const byKey = new Map(data.tasks.map((t) => [t.key, t]));
  const target = task && typeof task.input?.targetTaskId === "string" ? data.tasks.find((t) => t.id === task.input.targetTaskId) : undefined;

  return (
    <Sheet
      open={Boolean(taskId)}
      onOpenChange={(o) => !o && onClose()}
      title={task ? task.title : "Task"}
      description={
        task && (
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusBadge status={task.status} />
            <Chip>{task.key}</Chip>
            {task.type !== task.key && <Chip>{task.type}</Chip>}
            {task.role && <Chip>{task.role}</Chip>}
            <Chip>{task.complexity}</Chip>
          </div>
        )
      }
      actions={task && <TaskActions task={task} size="sm" />}
    >
      {!task ? (
        <EmptyState title="Task not found" description="It may belong to another project or was removed by replanning." />
      ) : (
        <>
          {task.blockedReason && (
            <div className="m-5 mb-0 flex gap-2 rounded-md border border-red-500/30 bg-red-500/8 px-3 py-2 text-[12.5px] text-red-200">
              <AlertOctagon className="mt-0.5 size-4 shrink-0 text-red-400" />
              <div>
                <div className="font-semibold text-red-300">Blocked</div>
                {task.blockedReason}
              </div>
            </div>
          )}
          <Section title="Description">
            <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-[#cdd6e4]">{task.description || <span className="text-subtle">No description.</span>}</p>
          </Section>
          <Section title="Facts">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-[12px]">
              {(
                [
                  ["Attempts", `${task.attempts} / ${task.maxAttempts}`],
                  ["Review cycles", task.reviewCycles],
                  ["Infra interruptions", task.infraInterruptions],
                  ["Cycle", task.cycle],
                  ["Priority", task.priority],
                  ["Preferred provider", task.preferredProvider ?? "auto"],
                  ["Last provider", task.lastProvider ?? "–"],
                  ["Leased by", task.leaseWorkerId ?? "–"],
                  ["Branch", task.branch ?? "–"],
                  ["Commit", task.commitSha ? task.commitSha.slice(0, 12) : "–"],
                  ["Started", formatDateTime(task.startedAt)],
                  ["Completed", formatDateTime(task.completedAt)],
                ] as Array<[string, ReactNode]>
              ).map(([k, v]) => (
                <div key={k} className="flex justify-between gap-2 border-b border-border/50 py-1">
                  <dt className="text-muted">{k}</dt>
                  <dd className="truncate font-mono text-[11.5px] text-[#cdd6e4]">{v}</dd>
                </div>
              ))}
            </dl>
            {(task.dependencies.length > 0 || target) && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                {task.dependencies.length > 0 && <span>Depends on</span>}
                {task.dependencies.map((d) => (
                  <Chip key={d} className={byKey.get(d)?.status === "COMPLETED" ? "text-emerald-300" : ""}>{d}</Chip>
                ))}
                {target && (
                  <>
                    <span className="ml-2">Targets</span>
                    <Chip>{target.key}</Chip>
                  </>
                )}
              </div>
            )}
            {(task.skills.length > 0 || task.requiredCaps.length > 0) && (
              <div className="mt-2 flex flex-wrap gap-1">
                {task.skills.map((s) => <Chip key={s} className="text-violet-300">skill:{s}</Chip>)}
                {task.requiredCaps.map((c) => <Chip key={c} className="text-cyan-300">cap:{c}</Chip>)}
              </div>
            )}
          </Section>
          <Section title={`Acceptance criteria (${task.acceptanceCriteria.length})`}>
            {task.acceptanceCriteria.length ? (
              <ul className="space-y-1">
                {task.acceptanceCriteria.map((c, i) => (
                  <li key={i} className="flex gap-2 text-[12.5px] text-[#cdd6e4]">
                    <CheckSquare className="mt-0.5 size-3.5 shrink-0 text-subtle" />
                    {c}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-subtle">None defined for this task.</p>
            )}
          </Section>
          <Section title={`Executions (${execs.length})`}>
            {execs.length ? (
              <div className="overflow-hidden rounded-md border border-border">
                <table className="w-full text-[12px]">
                  <thead className="bg-surface-2 text-[10.5px] uppercase tracking-wide text-subtle">
                    <tr>
                      <th className="px-2 py-1.5 text-left font-medium">#</th>
                      <th className="px-2 py-1.5 text-left font-medium">Status</th>
                      <th className="px-2 py-1.5 text-left font-medium">Provider</th>
                      <th className="px-2 py-1.5 text-left font-medium">Worker</th>
                      <th className="px-2 py-1.5 text-right font-medium">Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    {execs.map((e) => (
                      <tr key={e.id} className="border-t border-border/70 align-top">
                        <td className="px-2 py-1.5 font-mono text-muted">{e.attempt}</td>
                        <td className="px-2 py-1.5">
                          <StatusBadge status={e.status} />
                          {e.failureClass && <div className="mt-0.5 font-mono text-[10.5px] text-red-300">{e.failureClass}</div>}
                          {e.error && <div className="mt-0.5 line-clamp-3 text-[11px] text-muted" title={e.error}>{e.error}</div>}
                        </td>
                        <td className="px-2 py-1.5 font-mono text-[11px]">{e.provider ?? "system"}{e.model && <div className="text-subtle">{e.model}</div>}</td>
                        <td className="px-2 py-1.5 font-mono text-[11px]">{e.workerId}</td>
                        <td className="px-2 py-1.5 text-right font-mono text-[11px] tabular-nums">{formatDuration(e.durationMs ?? (e.status === "running" ? now - e.startedAt : null))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-xs text-subtle">Not executed yet{task.status === "READY" ? " - waiting for a worker with a free slot and an available provider." : "."}</p>
            )}
          </Section>
          {task.validation && (
            <Section title="Validation">
              <JsonBlock value={task.validation} />
            </Section>
          )}
          <Section title="Result">
            {task.result ? <JsonBlock value={task.result} className="max-h-[28rem]" /> : <p className="text-xs text-subtle">No result yet.</p>}
          </Section>
          {Object.keys(task.input ?? {}).length > 0 && (
            <Section title="Input">
              <JsonBlock value={task.input} />
            </Section>
          )}
        </>
      )}
    </Sheet>
  );
}
