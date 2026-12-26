import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { FolderOpen, Save } from "lucide-react";
import { api } from "@/lib/api";
import type { StudioSettings } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/input";
import { errorMessage } from "@/lib/utils";
import { Activity, AlertTriangle, Clock, Database, HardDrive, Lock, MemoryStick, Network, RefreshCcw, Shield, Timer } from "lucide-react";
import { useMetrics, useSystem } from "@/lib/queries";
import { cn, formatDuration, pct } from "@/lib/utils";
import { TONE_CLASSES, toneOf, statusLabel } from "@/lib/status";
import { Card, CardHeader } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState, ErrorState, Kpi, Skeleton } from "@/components/ui/misc";
import { PageHeader } from "@/components/shared/PageHeader";

function BarList({ rows, color = "bg-sky-400", format = (n: number) => String(n), colorOf }: { rows: Array<{ label: string; value: number; sub?: string }>; color?: string; format?: (n: number) => string; colorOf?: (label: string) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.label}>
          <div className="mb-0.5 flex items-baseline justify-between gap-2 text-[11.5px]">
            <span className="truncate text-[#c9d4e5]">{r.label}</span>
            <span className="shrink-0 font-mono tabular-nums text-muted">
              {format(r.value)}
              {r.sub && <span className="ml-1.5 text-subtle">{r.sub}</span>}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div className={cn("h-full rounded-full", colorOf ? colorOf(r.label) : color)} style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Stacked horizontal bar for the execution outcome split. */
function OutcomeBar({ parts }: { parts: Array<{ label: string; value: number; cls: string }> }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return <div className="h-3 rounded-full bg-surface-3" />;
  return (
    <div>
      <div className="flex h-3 overflow-hidden rounded-full bg-surface-3" role="img" aria-label={parts.map((p) => `${p.label} ${p.value}`).join(", ")}>
        {parts.filter((p) => p.value).map((p) => <div key={p.label} className={p.cls} style={{ width: `${(p.value / total) * 100}%` }} />)}
      </div>
      <div className="mt-2 flex flex-wrap gap-3 text-[11px] text-muted">
        {parts.map((p) => (
          <span key={p.label} className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-sm", p.cls)} />
            {p.label} <span className="font-mono text-[#c9d4e5]">{p.value}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function StudioSettingsCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings"], queryFn: () => api.get<StudioSettings>("/api/settings") });
  const [dir, setDir] = useState("");
  useEffect(() => {
    if (q.data) setDir(q.data.projectsDir);
  }, [q.data]);
  const save = useMutation({
    mutationFn: (projectsDir: string) => api.patch<StudioSettings>("/api/settings", { projectsDir }),
    onSuccess: (d) => {
      qc.setQueryData(["settings"], d);
      toast.success(`Projects root set to ${d.projectsDir}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const dirty = q.data && dir.trim() && dir.trim() !== q.data.projectsDir;
  return (
    <Card>
      <CardHeader title="Studio settings" icon={<FolderOpen />} description="Where new projects are created" />
      <form
        className="space-y-2 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) save.mutate(dir.trim());
        }}
      >
        <Label htmlFor="projects-dir">Projects root</Label>
        <div className="flex gap-2">
          <Input id="projects-dir" value={dir} onChange={(e) => setDir(e.target.value)} placeholder="/Users/me/projects" className="font-mono" disabled={!q.data} />
          <Button type="submit" disabled={!dirty || save.isPending}>
            <Save className="size-3.5" /> Save
          </Button>
        </div>
        <FieldHint>
          Every new project gets its own folder here (<span className="font-mono">{(q.data?.projectsDir ?? "<root>").replace(/\/+$/, "")}/&lt;project-name&gt;</span>) containing its git repository; the delivered code lands on its <span className="font-mono">main</span> branch.
          Existing projects keep their folder. Saved to <span className="font-mono">config.json</span>.
          {q.data && !q.data.active && <span className="text-amber-300"> Server-only mode: not used until you save a root that exists on your workers; new projects stay in each worker's workspace.</span>}
          {q.data?.projectsDirFromEnv && <span className="text-amber-300"> STUDIO_PROJECTS_DIR is set and wins again after a restart.</span>}
        </FieldHint>
      </form>
    </Card>
  );
}

export default function SystemPage() {
  const sys = useSystem();
  const metrics = useMetrics();
  const s = sys.data;
  const m = metrics.data;
  const ex = m?.executions;
  const finished = (ex?.succeeded ?? 0) + (ex?.failed ?? 0) + (ex?.lost ?? 0);

  return (
    <div className="mx-auto max-w-[1600px] space-y-4 p-4 sm:p-6">
      <PageHeader title="System" icon={<Activity />} description="Control-plane health and studio-wide execution metrics. The control plane never runs inference, builds or tests - workers do." />

      <StudioSettingsCard />

      {sys.error ? (
        <ErrorState error={sys.error} onRetry={() => void sys.refetch()} />
      ) : !s ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[86px]" />)}</div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <Kpi label="Uptime" icon={<Clock />} value={formatDuration(s.uptimeSec * 1000)} sub={`bind ${s.bind}`} />
            <Kpi label="Memory (RSS)" icon={<MemoryStick />} value={<>{s.rssMB}<span className="text-base text-subtle"> MB</span></>} sub={`heap used ${s.heapUsedMB} MB`} />
            <Kpi label="CPU" icon={<Activity />} value={`${s.cpuPercentSinceLastCall}%`} sub="since previous sample (5 s refresh)" />
            <Kpi label="Database" icon={<Database />} value={<>{s.dbSizeMB}<span className="text-base text-subtle"> MB</span></>} sub="SQLite (WAL)" />
            <Kpi label="Transport" icon={s.tls ? <Lock /> : <Network />} tone={s.tls ? "text-emerald-400" : "text-subtle"} value={s.tls ? "TLS" : "HTTP"} sub={s.tls ? "encrypted" : s.bind.startsWith("127.") || s.bind.startsWith("localhost") ? "loopback only" : "use a private encrypted network"} />
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Command sandbox" icon={<Shield />} />
              <div className="flex items-start gap-3 p-4 text-[12.5px]">
                <Badge tone={s.sandbox.available ? "green" : "amber"}>{s.sandbox.available ? "available" : "unavailable"}</Badge>
                <div>
                  <div className="font-mono text-[12px]">{String(s.sandbox.kind ?? "")}</div>
                  <div className="text-muted">{s.sandbox.detail}</div>
                </div>
              </div>
            </Card>
            <Card>
              <CardHeader title="Catalog" icon={<HardDrive />} description="Agents and skills loaded from the repository" />
              <div className="p-4 text-[12.5px]">
                {s.catalogErrors.length ? (
                  <ul className="space-y-1">
                    {s.catalogErrors.map((e, i) => (
                      <li key={i} className="flex gap-2 text-amber-200"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" />{e}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-emerald-300">All agent and skill definitions loaded without errors.</span>
                )}
              </div>
            </Card>
          </div>
        </>
      )}

      {metrics.error ? (
        <ErrorState error={metrics.error} onRetry={() => void metrics.refetch()} />
      ) : !m ? (
        <Skeleton className="h-64" />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <Kpi label="Executions" icon={<Activity />} value={ex?.total ?? 0} sub={`${ex?.running ?? 0} running now`} />
            <Kpi label="Success rate" value={pct(ex?.succeeded ?? 0, finished) === null ? "–" : `${pct(ex?.succeeded ?? 0, finished)}%`} sub={`${finished} finished`} />
            <Kpi label="Avg duration" icon={<Timer />} value={formatDuration(ex?.avgDurationMs)} sub="per execution" />
            <Kpi label="Avg queue wait" icon={<Clock />} value={formatDuration(m.queue.avgQueueMs)} sub="queued → started" />
            <Kpi label="Retries" icon={<RefreshCcw />} value={m.retries.retries ?? 0} sub={`${m.retries.interruptions ?? 0} infrastructure interruptions`} />
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-1">
              <CardHeader title="Execution outcomes" />
              <div className="p-4">
                <OutcomeBar
                  parts={[
                    { label: "succeeded", value: ex?.succeeded ?? 0, cls: "bg-emerald-400" },
                    { label: "failed", value: ex?.failed ?? 0, cls: "bg-red-400" },
                    { label: "lost", value: ex?.lost ?? 0, cls: "bg-amber-400" },
                    { label: "running", value: ex?.running ?? 0, cls: "bg-sky-400" },
                  ]}
                />
                <div className="mt-5">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted">Tasks by status</div>
                  {m.tasks.length ? (
                    <BarList rows={m.tasks.map((t) => ({ label: statusLabel(t.status), value: t.n }))} colorOf={(l) => TONE_CLASSES[toneOf(l.toUpperCase().replace(/ /g, "_"))].bar} />
                  ) : (
                    <EmptyState compact title="No tasks yet" />
                  )}
                </div>
              </div>
            </Card>
            <Card>
              <CardHeader title="By role" description="Executions per agent role / system task" />
              <div className="max-h-96 overflow-y-auto p-4">
                {m.byRole.length ? (
                  <BarList rows={[...m.byRole].sort((a, b) => b.total - a.total).map((r) => ({ label: r.role, value: r.total, sub: `${pct(r.succeeded ?? 0, r.total) ?? 0}% ok · ${formatDuration(r.avgDurationMs)}` }))} />
                ) : (
                  <EmptyState compact title="No executions yet" />
                )}
              </div>
            </Card>
            <div className="space-y-4">
              <Card>
                <CardHeader title="Failure classes" />
                <div className="p-4">
                  {m.failureClasses.length ? (
                    <BarList rows={[...m.failureClasses].sort((a, b) => b.n - a.n).map((f) => ({ label: f.failureClass, value: f.n }))} color="bg-red-400" />
                  ) : (
                    <EmptyState compact title="No failures recorded" />
                  )}
                </div>
              </Card>
              <Card>
                <CardHeader title="Gate failures" />
                <div className="p-4">
                  {m.gateFailures.length ? (
                    <BarList rows={[...m.gateFailures].sort((a, b) => b.n - a.n).map((g) => ({ label: g.gate.replace(/_/g, " "), value: g.n }))} color="bg-amber-400" />
                  ) : (
                    <EmptyState compact title="No gate has failed" />
                  )}
                </div>
              </Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
