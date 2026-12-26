import { useMemo, useState } from "react";
import { History, Search, ShieldAlert } from "lucide-react";
import type { EventLevel, ProjectBundle } from "@/lib/types";
import { useAudit, useProjectEvents } from "@/lib/queries";
import { TONE_CLASSES, toneOf } from "@/lib/status";
import { cn, formatDateTime } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/misc";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Segmented } from "@/components/ui/tabs";

const LEVELS: EventLevel[] = ["info", "success", "decision", "warn", "error"];

export function HistoryTab({ data, onOpenTask }: { data: ProjectBundle; onOpenTask: (id: string) => void }) {
  const [view, setView] = useState<"events" | "audit">("events");
  return (
    <div>
      <div className="mb-3">
        <Segmented
          ariaLabel="History view"
          value={view}
          onChange={setView}
          options={[
            { value: "events", label: <><History /> Event log</> },
            { value: "audit", label: <><ShieldAlert /> Audit log</> },
          ]}
        />
      </div>
      {view === "events" ? <EventLog data={data} onOpenTask={onOpenTask} /> : <AuditLog projectId={data.project.id} />}
    </div>
  );
}

function EventLog({ data, onOpenTask }: { data: ProjectBundle; onOpenTask: (id: string) => void }) {
  const { data: events, isLoading, error, refetch } = useProjectEvents(data.project.id);
  const [levels, setLevels] = useState<Set<EventLevel>>(new Set(LEVELS));
  const [type, setType] = useState("all");
  const [q, setQ] = useState("");
  const taskById = useMemo(() => new Map(data.tasks.map((t) => [t.id, t])), [data.tasks]);
  const types = useMemo(() => [...new Set((events ?? []).map((e) => e.type.split(".")[0]))].sort(), [events]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (events ?? []).filter(
      (e) => levels.has(e.level) && (type === "all" || e.type.split(".")[0] === type) && (!s || e.message.toLowerCase().includes(s) || e.type.toLowerCase().includes(s)),
    );
  }, [events, levels, type, q]);

  const toggle = (l: EventLevel) => {
    const n = new Set(levels);
    if (n.has(l)) n.delete(l);
    else n.add(l);
    setLevels(n);
  };

  return (
    <Card>
      <CardHeader
        title="Event log"
        icon={<History />}
        actions={<span className="font-mono text-[11px] text-subtle">{shown.length} / {events?.length ?? 0}</span>}
      >
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search messages…" aria-label="Search events" className="h-7 pl-8 text-xs" />
          </div>
          <Select ariaLabel="Event type" value={type} onValueChange={setType} options={[{ value: "all", label: "All types" }, ...types.map((t) => ({ value: t, label: `${t}.*` }))]} className="h-7 text-xs" />
          <div className="flex gap-1" role="group" aria-label="Levels">
            {LEVELS.map((l) => (
              <button
                key={l}
                type="button"
                aria-pressed={levels.has(l)}
                onClick={() => toggle(l)}
                className={cn("h-6 rounded border px-2 text-[11px] capitalize transition-opacity cursor-pointer", TONE_CLASSES[toneOf(l)].badge, !levels.has(l) && "opacity-35")}
              >
                {l}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      {isLoading ? (
        <div className="space-y-2 p-4">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-7" />)}</div>
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : shown.length ? (
        <div className="max-h-[max(20rem,calc(100dvh-340px))] overflow-y-auto">
          <table className="stack-table w-full text-[12.5px]">
            <tbody>
              {shown.map((e) => {
                const t = e.taskId ? taskById.get(e.taskId) : undefined;
                return (
                  <tr key={e.id} className="border-b border-border/50 align-top hover:bg-surface-2/40">
                    <td className="w-40 whitespace-nowrap px-4 py-1.5 font-mono text-[11px] text-subtle">{formatDateTime(e.ts)}</td>
                    <td className="w-20 px-2 py-1.5"><Badge tone={toneOf(e.level)}>{e.level}</Badge></td>
                    <td className="w-44 px-2 py-1.5 font-mono text-[11px] text-muted">{e.type}</td>
                    <td className="stack-main break-words px-2 py-1.5 text-[#cdd6e4]">
                      {e.message}
                      {e.data && Object.keys(e.data).length > 0 && (
                        <details className="mt-0.5">
                          <summary className="cursor-pointer text-[10.5px] text-subtle">data</summary>
                          <pre className="mt-1 max-h-48 overflow-auto rounded border border-border bg-[#0a101b] p-2 font-mono text-[10.5px] text-muted">{JSON.stringify(e.data, null, 2)}</pre>
                        </details>
                      )}
                    </td>
                    <td className="w-32 px-4 py-1.5 text-right">
                      {t && (
                        <button type="button" onClick={() => onOpenTask(t.id)} className="font-mono text-[11px] text-sky-300 hover:underline cursor-pointer">
                          {t.key}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState compact icon={<History />} title={events?.length ? "No events match the filters" : "No events yet"} />
      )}
    </Card>
  );
}

function AuditLog({ projectId }: { projectId: string }) {
  const { data, isLoading, error, refetch } = useAudit(projectId);
  const [q, setQ] = useState("");
  const shown = (data ?? []).filter((a) => !q.trim() || `${a.action} ${a.detail} ${a.actor} ${a.worker_id ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Card>
      <CardHeader title="Audit log" icon={<ShieldAlert />} description="Every command executed on workers and every user action, with secrets redacted" actions={<span className="font-mono text-[11px] text-subtle">{shown.length}</span>}>
        <div className="relative mt-2 w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search audit…" aria-label="Search audit log" className="h-7 pl-8 text-xs" />
        </div>
      </CardHeader>
      {isLoading ? (
        <div className="space-y-2 p-4">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-7" />)}</div>
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : shown.length ? (
        <div className="max-h-[max(20rem,calc(100dvh-340px))] overflow-auto">
          <table className="stack-table w-full text-[12px]">
            <thead className="sticky top-0 bg-surface text-[10.5px] uppercase tracking-wide text-subtle">
              <tr className="border-b border-border">
                <th className="px-4 py-1.5 text-left font-medium">Time</th>
                <th className="px-2 py-1.5 text-left font-medium">Actor</th>
                <th className="px-2 py-1.5 text-left font-medium">Action</th>
                <th className="px-2 py-1.5 text-left font-medium">Detail</th>
                <th className="px-2 py-1.5 text-left font-medium">Worker</th>
                <th className="px-4 py-1.5 text-left font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id} className="border-b border-border/50 align-top">
                  <td className="whitespace-nowrap px-4 py-1.5 font-mono text-[11px] text-subtle">{formatDateTime(a.ts)}</td>
                  <td className="px-2 py-1.5">{a.actor}</td>
                  <td className="px-2 py-1.5 font-mono text-[11px]">{a.action}</td>
                  <td className="stack-main max-w-xl px-2 py-1.5 font-mono text-[11px] text-muted"><span className="line-clamp-3 break-all">{a.detail}</span></td>
                  <td className="px-2 py-1.5 font-mono text-[11px] text-muted">{a.worker_id ?? "–"}</td>
                  <td className="px-4 py-1.5 text-[11px]">{a.outcome ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState compact icon={<ShieldAlert />} title={data?.length ? "No entries match" : "No audit entries for this project yet"} />
      )}
    </Card>
  );
}
