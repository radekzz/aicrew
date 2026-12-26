import { useState, type Dispatch, type SetStateAction } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { BatteryCharging, Check, Cpu, Loader2, Minus, Plus, Server, X } from "lucide-react";
import { api } from "@/lib/api";
import { useAction, useOverview, useWorkers } from "@/lib/queries";
import type { Execution, Worker } from "@/lib/types";
import { cn, formatAgo, formatDuration, useNow } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState, ErrorState, Meter, Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { PageHeader } from "@/components/shared/PageHeader";

export default function WorkersPage() {
  const { data: workers, isLoading, error, refetch } = useWorkers();
  const running = useQuery({ queryKey: ["executions", "running"], queryFn: () => api.get<Execution[]>("/api/executions?status=running&limit=500") });
  const { data: overview } = useOverview();
  const now = useNow(1000);
  const projectName = new Map((overview?.projects ?? []).map((p) => [p.id, p.name]));

  return (
    <div className="mx-auto max-w-[1600px] p-4 sm:p-6">
      <PageHeader
        title="Workers"
        icon={<Server />}
        description="Machines that lease tasks from the control plane and run agents, builds, tests and browsers. Heartbeats report resources and provider availability."
      />
      {error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : isLoading ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">{Array.from({ length: 2 }, (_, i) => <Skeleton key={i} className="h-80" />)}</div>
      ) : !workers?.length ? (
        <Card>
          <EmptyState
            icon={<Server />}
            title="No worker has registered yet"
            description={<>Run <code className="kbd">pnpm worker:start</code> on this machine (or <code className="kbd">pnpm studio:start</code> to launch control plane + local worker). Remote workers need the worker token and the server URL.</>}
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {workers.map((w) => (
            <WorkerCard key={w.id} w={w} now={now} running={(running.data ?? []).filter((e) => e.workerId === w.id)} projectName={projectName} />
          ))}
        </div>
      )}
    </div>
  );
}

function WorkerCard({ w, now, running, projectName }: { w: Worker; now: number; running: Execution[]; projectName: Map<string, string> }) {
  const r = w.resources;
  const hbAge = now - w.lastHeartbeat;
  const stale = w.status === "online" && hbAge > 60_000;
  const memUsed = r ? r.memoryTotalMB - r.memoryFreeMB : null;
  const cpu = r?.cpuPercent ?? (r ? Math.min(100, (r.loadAvg1 / Math.max(1, r.cpuCount)) * 100) : null);
  const lightSlots = w.maxConcurrent > 0 ? (w.lightSlots ?? 0) : 0;
  const diskUsed = r?.diskTotalGB !== undefined && r?.diskFreeGB !== undefined ? r.diskTotalGB - r.diskFreeGB : null;

  return (
    <Card className={cn(w.status === "offline" && "opacity-75")}>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-border px-4 py-3 sm:flex-nowrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold">{w.name ?? w.id}</h3>
            <StatusBadge status={w.status} />
            {stale && <span className="text-[11px] text-amber-300">heartbeat late</span>}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-[11px] text-muted">
            <span>{w.id}</span>
            <span>{w.platform}/{w.architecture}</span>
            <span>{w.memoryGb} GB RAM</span>
            {w.version && <span>v{w.version}</span>}
          </div>
        </div>
        <div className="flex gap-1.5 text-[11px] sm:block sm:text-right">
          <div className="text-subtle">last heartbeat</div>
          <div className={cn("font-mono tabular-nums", stale ? "text-amber-300" : "text-[#c9d4e5]")}>{formatAgo(w.lastHeartbeat, now)}</div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 p-4 md:grid-cols-2">
        <div className="space-y-2.5">
          <Meter label={`CPU (${r?.cpuCount ?? "?"} cores)`} value={cpu} max={100} display={cpu === null ? "n/a" : `${Math.round(cpu)}%${r?.cpuPercent === undefined ? " (load)" : ""}`} />
          <Meter label="Memory" value={memUsed} max={r?.memoryTotalMB ?? 0} display={r ? `${(r.memoryFreeMB / 1024).toFixed(1)} GB free / ${(r.memoryTotalMB / 1024).toFixed(1)} GB` : "n/a"} />
          <Meter label="Disk" value={diskUsed} max={r?.diskTotalGB ?? 0} display={r?.diskFreeGB !== undefined ? `${r.diskFreeGB.toFixed(0)} GB free${r.diskTotalGB ? ` / ${r.diskTotalGB.toFixed(0)} GB` : ""}` : "n/a"} />
          {r?.batteryPercent !== undefined && (
            <Meter
              label={<span className="inline-flex items-center gap-1">{r.onBattery ? "Battery (discharging)" : <><BatteryCharging className="size-3" /> Battery (AC)</>}</span>}
              value={r.batteryPercent}
              max={100}
              display={`${Math.round(r.batteryPercent)}%`}
              tone={r.batteryPercent < 20 ? "bg-red-400" : r.batteryPercent < 40 ? "bg-amber-400" : "bg-emerald-400"}
              warnAt={2}
            />
          )}
          {!r && <p className="text-[11px] text-subtle">No resource report yet - sent with the first heartbeat.</p>}
        </div>
        <div>
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px]">
            <span className="text-muted">Concurrency</span>
            <LimitEditor w={w} />
          </div>
          <div className="mb-1.5 flex items-center justify-end text-[11px]">
            <LightSlotsEditor w={w} />
          </div>
          <div className="mb-3 flex gap-1" aria-label={`${running.length} of ${w.maxConcurrent} slots used (+${lightSlots} light)`}>
            {Array.from({ length: Math.max(w.maxConcurrent + lightSlots, running.length) }, (_, i) => (
              <span
                key={i}
                title={i >= w.maxConcurrent && i < w.maxConcurrent + lightSlots ? "light slot (input triage, replans)" : undefined}
                className={cn(
                  "h-2 flex-1 rounded-sm",
                  i < running.length ? "bg-sky-400" : "bg-surface-3",
                  i >= w.maxConcurrent && i < w.maxConcurrent + lightSlots && "ring-1 ring-inset ring-violet-400/60",
                )}
              />
            ))}
            {w.maxConcurrent === 0 && <span className="text-[11px] text-amber-300">paused (limit 0)</span>}
          </div>
          <div className="text-[11px] text-muted">Capabilities</div>
          <div className="mt-1 flex flex-wrap gap-1">
            {w.capabilities.length ? w.capabilities.map((c) => <Chip key={c}>{c}</Chip>) : <span className="text-[11px] text-subtle">none reported</span>}
          </div>
        </div>
      </div>

      <div className="border-t border-border px-4 py-3">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">Providers</div>
        {w.providers.length ? (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full text-[12px]">
              <thead className="bg-surface-2 text-[10px] uppercase tracking-wide text-subtle">
                <tr>
                  <th className="px-2.5 py-1 text-left font-medium">Provider</th>
                  <th className="px-2 py-1 text-center font-medium">Installed</th>
                  <th className="px-2 py-1 text-center font-medium">Auth</th>
                  <th className="px-2 py-1 text-center font-medium">Available</th>
                  <th className="px-2.5 py-1 text-left font-medium">Version / reason</th>
                </tr>
              </thead>
              <tbody>
                {w.providers.map((p) => (
                  <tr key={p.id} className="border-t border-border/70">
                    <td className="px-2.5 py-1 font-mono">{p.id}</td>
                    <td className="px-2 py-1 text-center"><YesNo v={p.installed} /></td>
                    <td className="px-2 py-1 text-center">{p.authenticated === "unknown" ? <span className="text-[11px] text-subtle">?</span> : <YesNo v={p.authenticated === "yes"} />}</td>
                    <td className="px-2 py-1 text-center"><YesNo v={p.available} /></td>
                    <td className="max-w-60 truncate px-2.5 py-1 text-[11px] text-muted" title={p.reason ?? p.version}>
                      {p.cooldownUntil && p.cooldownUntil > now ? <span className="text-amber-300">cooldown {formatDuration(p.cooldownUntil - now)} · </span> : null}
                      {p.version ?? ""}
                      {p.reason ? `${p.version ? " · " : ""}${p.reason}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-[11px] text-subtle">No providers reported.</p>
        )}
      </div>

      <div className="border-t border-border px-4 py-3">
        <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">Running tasks ({running.length})</div>
        {running.length ? (
          <ul className="space-y-1">
            {running.map((e) => (
              <li key={e.id} className="flex items-center gap-2 text-[12px]">
                <span className="size-1.5 animate-pulse-soft rounded-full bg-sky-400" />
                <Link to={`/projects/${e.projectId}/agents?exec=${e.id}`} className="min-w-0 flex-1 truncate hover:text-sky-300">
                  {e.role ?? e.taskType} <span className="text-subtle">· {projectName.get(e.projectId) ?? e.projectId}</span>
                </Link>
                <span className="font-mono text-[11px] text-muted">{e.provider ?? "system"}</span>
                <span className="w-16 text-right font-mono text-[11px] tabular-nums text-sky-300">{formatDuration(now - e.startedAt)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[11px] text-subtle">Idle.</p>
        )}
      </div>
    </Card>
  );
}

function YesNo({ v }: { v: boolean }) {
  return v ? <Check className="mx-auto size-3.5 text-emerald-400" aria-label="yes" /> : <X className="mx-auto size-3.5 text-red-400/80" aria-label="no" />;
}

function LimitEditor({ w }: { w: Worker }) {
  const [value, setValue] = useSyncedValue(w.maxConcurrent);
  const dirty = value !== w.maxConcurrent;
  const save = useAction({
    fn: () => api.post(`/api/workers/${w.id}/limit`, { maxConcurrent: value }),
    success: `${w.name ?? w.id}: max ${value} concurrent agent(s)`,
    invalidate: [["workers"], ["overview"]],
  });
  return (
    <div className="flex items-center gap-1">
      <Tooltip content="Maximum concurrent tasks on this worker (0 pauses leasing)">
        <span className="text-subtle">max</span>
      </Tooltip>
      <Button size="icon-sm" variant="ghost" className="size-6" aria-label="Decrease limit" onClick={() => setValue((v) => Math.max(0, v - 1))}>
        <Minus />
      </Button>
      <span className="w-5 text-center font-mono text-[12px] tabular-nums">{value}</span>
      <Button size="icon-sm" variant="ghost" className="size-6" aria-label="Increase limit" onClick={() => setValue((v) => Math.min(32, v + 1))}>
        <Plus />
      </Button>
      {dirty && (
        <Button size="xs" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? <Loader2 className="animate-spin" /> : <Cpu />} Apply
        </Button>
      )}
    </div>
  );
}

function LightSlotsEditor({ w }: { w: Worker }) {
  const current = w.lightSlots ?? 0;
  const [value, setValue] = useSyncedValue(current);
  const dirty = value !== current;
  const save = useAction({
    fn: () => api.post(`/api/workers/${w.id}/limit`, { lightSlots: value }),
    success: `${w.name ?? w.id}: ${value} light slot(s)`,
    invalidate: [["workers"], ["overview"]],
  });
  return (
    <div className="flex items-center gap-1">
      <Tooltip content="Extra slots on top of max for short structured tasks (input triage, replans), so a user input never waits behind long builds (0 disables)">
        <span className="text-subtle">light</span>
      </Tooltip>
      <Button size="icon-sm" variant="ghost" className="size-6" aria-label="Decrease light slots" onClick={() => setValue((v) => Math.max(0, v - 1))}>
        <Minus />
      </Button>
      <span className="w-5 text-center font-mono text-[12px] tabular-nums">{value}</span>
      <Button size="icon-sm" variant="ghost" className="size-6" aria-label="Increase light slots" onClick={() => setValue((v) => Math.min(8, v + 1))}>
        <Plus />
      </Button>
      {dirty && (
        <Button size="xs" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? <Loader2 className="animate-spin" /> : <Cpu />} Apply
        </Button>
      )}
    </div>
  );
}

/** Local editor state that follows the server value (e.g. changed elsewhere) until the user edits it. */
function useSyncedValue(external: number): [number, Dispatch<SetStateAction<number>>] {
  const [value, setValue] = useState(external);
  const [base, setBase] = useState(external);
  if (external !== base) {
    setBase(external);
    if (value === base) setValue(external);
  }
  return [value, setValue];
}
