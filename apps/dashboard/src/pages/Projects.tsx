import { useMemo, useState } from "react";
import { Link } from "react-router";
import { AlertOctagon, Boxes, CheckCircle2, CircleDashed, FolderKanban, Gauge, LayoutGrid, List, Play, Plus, Rows3, Server, Zap } from "lucide-react";
import { useOverview } from "@/lib/queries";
import type { ProjectSummary } from "@/lib/types";
import { cn, formatAgo, pct, useNow } from "@/lib/utils";
import { PHASE_LABEL, TONE_CLASSES, toneOf } from "@/lib/status";
import { Card, CardHeader } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { EmptyState, ErrorState, Kpi, Skeleton } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/tabs";
import { PageHeader } from "@/components/shared/PageHeader";
import { GateChips } from "@/components/shared/GateChips";
import { EventRow } from "@/components/shared/EventRow";
import { useOpenWizard } from "@/components/layout/AppShell";

export function ProjectsPage() {
  const { data, isLoading, error, refetch } = useOverview();
  const [view, setView] = useState<"cards" | "table">("cards");
  const [filter, setFilter] = useState<"all" | "active" | "done">("all");
  const openWizard = useOpenWizard();
  const now = useNow(10_000);

  const projects = useMemo(() => {
    const ps = data?.projects ?? [];
    if (filter === "active") return ps.filter((p) => ["running", "paused", "blocked", "draft"].includes(p.status));
    if (filter === "done") return ps.filter((p) => ["completed", "cancelled"].includes(p.status));
    return ps;
  }, [data, filter]);

  if (error) return <div className="p-6"><ErrorState error={error} onRetry={() => void refetch()} /></div>;

  const m = data?.metrics.executions;
  const finished = (m?.succeeded ?? 0) + (m?.failed ?? 0) + (m?.lost ?? 0);
  const success = m ? pct(m.succeeded ?? 0, finished) : null;
  const workers = data?.workers ?? [];
  const online = workers.filter((w) => w.status === "online");
  const capacity = online.reduce((s, w) => s + w.maxConcurrent, 0);
  const ps = data?.projects ?? [];
  const nameById = new Map(ps.map((p) => [p.id, p.name]));

  return (
    <div className="mx-auto max-w-[1600px] p-4 sm:p-6">
      <PageHeader
        title="Projects"
        description="Every project the studio is building, with live phase, progress, quality gates and blockers."
      />

      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {isLoading ? (
          Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[86px]" />)
        ) : (
          <>
            <Kpi label="Active projects" icon={<FolderKanban />} value={ps.filter((p) => p.status === "running").length} sub={`${ps.length} total · ${ps.filter((p) => p.status === "completed").length} completed`} />
            <Kpi
              label="Workers online"
              icon={<Server />}
              tone={online.length ? "text-emerald-400" : "text-subtle"}
              value={<span>{online.length}<span className="text-base text-subtle">/{workers.length}</span></span>}
              sub={online.length ? `${capacity} concurrent agent slots` : "No worker connected - tasks wait in READY"}
            />
            <Kpi label="Running executions" icon={<Zap />} tone="text-sky-400" value={m?.running ?? 0} sub={`${m?.total ?? 0} executions all-time`} />
            <Kpi
              label="Success rate"
              icon={<Gauge />}
              tone="text-emerald-400"
              value={success === null ? "–" : `${success}%`}
              sub={finished ? `${m?.succeeded ?? 0} ok · ${m?.failed ?? 0} failed · ${m?.lost ?? 0} lost` : "No finished executions yet"}
            />
            <Kpi label="Blocked" icon={<AlertOctagon />} tone="text-red-400" value={ps.filter((p) => p.status === "blocked").length} sub={`${ps.reduce((s, p) => s + p.failedTasks, 0)} blocked/failed tasks`} />
          </>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1fr_340px]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <Segmented
              ariaLabel="Filter projects"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: `All (${ps.length})` },
                { value: "active", label: "Active" },
                { value: "done", label: "Finished" },
              ]}
            />
            <Segmented
              ariaLabel="Layout"
              value={view}
              onChange={setView}
              options={[
                { value: "cards", label: <><LayoutGrid /> Cards</> },
                { value: "table", label: <><List /> Table</> },
              ]}
            />
          </div>
          {isLoading ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-52" />)}
            </div>
          ) : projects.length === 0 ? (
            <Card>
              <EmptyState
                icon={<Boxes />}
                title={ps.length ? "No projects match this filter" : "No projects yet"}
                description={ps.length ? undefined : "Describe what you want built in plain language. The studio plans the work, assigns agents to workers and verifies the result with quality gates."}
                action={!ps.length && <Button onClick={openWizard}><Plus /> Create the first project</Button>}
              />
            </Card>
          ) : view === "cards" ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {projects.map((p) => <ProjectCard key={p.id} p={p} now={now} />)}
            </div>
          ) : (
            <ProjectTable projects={projects} now={now} />
          )}
        </div>

        <Card className="flex max-h-[calc(100vh-260px)] min-h-80 flex-col self-start">
          <CardHeader title="Studio activity" icon={<Rows3 />} description="Latest events across all projects" />
          <div className="min-h-0 flex-1 overflow-y-auto">
            {isLoading ? (
              <div className="space-y-2 p-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-9" />)}</div>
            ) : data?.recentEvents.length ? (
              data.recentEvents.map((e) => <EventRow key={e.id} e={e} now={now} showProject projectName={e.projectId ? nameById.get(e.projectId) : undefined} dense />)
            ) : (
              <EmptyState compact icon={<CircleDashed />} title="No activity yet" />
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}

function TaskCounts({ p }: { p: ProjectSummary }) {
  const c = p.taskCounts;
  const running = (c.RUNNING ?? 0) + (c.QUEUED ?? 0);
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  return (
    <div className="grid grid-cols-2 gap-2 text-center min-[420px]:grid-cols-4">
      {[
        { label: "Work done", value: `${p.workDone}/${p.workTotal}`, cls: "text-emerald-300" },
        { label: "Running", value: running, cls: running ? "text-sky-300" : "" },
        { label: "Failed", value: p.failedTasks, cls: p.failedTasks ? "text-red-300" : "" },
        { label: "Artifacts", value: p.artifactCount, cls: "" },
      ].map((x) => (
        <div key={x.label} className="rounded-md border border-border/70 bg-surface-2/50 px-1 py-1.5">
          <div className={cn("text-sm font-semibold tabular-nums", x.cls || "text-[#c9d4e5]")}>{x.value}</div>
          <div className="text-[10px] uppercase tracking-wide text-subtle">{x.label}</div>
        </div>
      ))}
      <span className="sr-only">{total} tasks in total</span>
    </div>
  );
}

function ProjectCard({ p, now }: { p: ProjectSummary; now: number }) {
  const tone = toneOf(p.status);
  return (
    <Link
      to={`/projects/${p.id}`}
      className={cn(
        "group block rounded-lg border border-border bg-surface/90 p-4 transition-all hover:border-border-strong hover:bg-surface-2/60 focus-visible:ring-2",
        p.status === "blocked" && "border-red-500/30",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold tracking-tight group-hover:text-sky-200">{p.name}</h3>
            <StatusBadge status={p.status} />
          </div>
          <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-muted">{p.description || p.assignment}</p>
        </div>
        <span className="shrink-0 text-[10.5px] text-subtle">{formatAgo(p.updatedAt, now)}</span>
      </div>

      <div className="mt-3.5">
        <div className="mb-1.5 flex items-center justify-between text-[11px]">
          <span className="flex items-center gap-1.5 font-medium text-[#c9d4e5]">
            <span className={cn("size-1.5 rounded-full", TONE_CLASSES[tone].dot)} />
            {PHASE_LABEL[p.phase] ?? p.phase}
          </span>
          <span className="font-mono tabular-nums text-muted">{Math.round(p.progress * 100)}%</span>
        </div>
        <Progress value={p.progress * 100} label={`${p.name} progress`} barClassName={TONE_CLASSES[tone].bar} />
      </div>

      <div className="mt-3.5">
        <TaskCounts p={p} />
      </div>

      {p.blocker && (
        <div className="mt-3 flex gap-2 rounded-md border border-red-500/25 bg-red-500/8 px-2.5 py-2 text-xs text-red-200">
          <AlertOctagon className="mt-0.5 size-3.5 shrink-0 text-red-400" />
          <span className="line-clamp-2">{p.blocker}</span>
        </div>
      )}

      <div className="mt-3 border-t border-border/70 pt-3">
        <GateChips gates={p.gates} />
      </div>
    </Link>
  );
}

function ProjectTable({ projects, now }: { projects: ProjectSummary[]; now: number }) {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full min-w-[860px] text-left text-[12.5px]">
        <thead className="border-b border-border text-[10.5px] uppercase tracking-wider text-subtle">
          <tr>
            <th className="px-3 py-2 font-medium">Project</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2 font-medium">Phase</th>
            <th className="w-40 px-3 py-2 font-medium">Progress</th>
            <th className="px-3 py-2 text-right font-medium">Work</th>
            <th className="px-3 py-2 text-right font-medium">Running</th>
            <th className="px-3 py-2 text-right font-medium">Failed</th>
            <th className="px-3 py-2 font-medium">Quality</th>
            <th className="px-3 py-2 text-right font-medium">Updated</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <tr key={p.id} className="border-b border-border/60 last:border-0 hover:bg-surface-2/50">
              <td className="max-w-64 px-3 py-2">
                <Link to={`/projects/${p.id}`} className="font-medium hover:text-sky-300">{p.name}</Link>
                {p.blocker ? <div className="truncate text-[11px] text-red-300">{p.blocker}</div> : <div className="truncate text-[11px] text-muted">{p.description}</div>}
              </td>
              <td className="px-3 py-2"><StatusBadge status={p.status} /></td>
              <td className="px-3 py-2 text-[#c9d4e5]">{PHASE_LABEL[p.phase] ?? p.phase}</td>
              <td className="px-3 py-2">
                <div className="flex items-center gap-2">
                  <Progress value={p.progress * 100} barClassName={TONE_CLASSES[toneOf(p.status)].bar} label={`${p.name} progress`} />
                  <span className="w-8 text-right font-mono text-[11px] text-muted">{Math.round(p.progress * 100)}%</span>
                </div>
              </td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">{p.workDone}/{p.workTotal}</td>
              <td className="px-3 py-2 text-right font-mono tabular-nums">{p.running ? <span className="inline-flex items-center gap-1 text-sky-300"><Play className="size-3" />{p.running}</span> : 0}</td>
              <td className={cn("px-3 py-2 text-right font-mono tabular-nums", p.failedTasks && "text-red-300")}>{p.failedTasks}</td>
              <td className="px-3 py-2">
                <div className="flex gap-0.5">
                  {p.gates.length ? p.gates.map((g) => <span key={g.gate} title={`${g.gate}: ${g.status}`} className={cn("size-2 rounded-sm", TONE_CLASSES[toneOf(g.status)].dot)} />) : <span className="text-[11px] text-subtle">–</span>}
                  {p.gates.some((g) => g.status === "passed") && <CheckCircle2 className="ml-1 size-3 text-emerald-400" />}
                </div>
              </td>
              <td className="px-3 py-2 text-right text-[11px] text-muted">{formatAgo(p.updatedAt, now)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
