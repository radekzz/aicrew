import { useCallback, useEffect, useRef } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { Activity, Bot, ChevronRight, FileBox, FolderGit2, History, KanbanSquare, ShieldCheck, SearchX } from "lucide-react";
import { useProject } from "@/lib/queries";
import { ApiError } from "@/lib/api";
import { formatAgo, useNow } from "@/lib/utils";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, ErrorState } from "@/components/ui/misc";
import { PageSkeleton } from "@/components/layout/PageSkeleton";
import { Progress } from "@/components/ui/progress";
import { TONE_CLASSES, toneOf } from "@/lib/status";
import { ProjectControls } from "./ProjectControls";
import { PhaseStepper } from "./PhaseStepper";
import { TaskDrawer } from "./TaskDrawer";
import { MissionControl } from "./MissionControl";
import { AgentMonitor } from "./AgentMonitor";
import { TaskBoard } from "./TaskBoard";
import { QualityCenter } from "./QualityCenter";
import { ArtifactsTab } from "./ArtifactsTab";
import { HistoryTab } from "./HistoryTab";

const TABS = [
  { id: "mission", label: "Mission control", icon: Activity },
  { id: "agents", label: "Agent monitor", icon: Bot },
  { id: "board", label: "Task board", icon: KanbanSquare },
  { id: "quality", label: "Quality center", icon: ShieldCheck },
  { id: "artifacts", label: "Preview & artifacts", icon: FileBox },
  { id: "history", label: "History", icon: History },
] as const;

export default function ProjectPage() {
  const { id = "", tab = "mission" } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { data, isLoading, error, refetch } = useProject(id);
  const now = useNow(15_000);
  const selectedTask = params.get("task");

  const openTask = useCallback(
    (taskId: string | null) => {
      const p = new URLSearchParams(params);
      if (taskId) p.set("task", taskId);
      else p.delete("task");
      setParams(p, { replace: !taskId });
    },
    [params, setParams],
  );

  // On narrow screens the tab strip scrolls; keep the active tab visible.
  const tabsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    tabsRef.current?.querySelector('[data-state="active"]')?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [tab, isLoading]);

  if (isLoading) return <PageSkeleton />;
  if (error instanceof ApiError && error.status === 404)
    return (
      <EmptyState
        icon={<SearchX />}
        title="Project not found"
        description="It may have been deleted."
        action={
          <Button asChild variant="outline" size="sm">
            <Link to="/">Back to projects</Link>
          </Button>
        }
      />
    );
  if (error || !data) return <div className="p-6"><ErrorState error={error} onRetry={() => void refetch()} /></div>;

  const p = data.project;
  const activeTab = TABS.some((t) => t.id === tab) ? tab : "mission";

  return (
    <div className="flex min-h-full flex-col">
      <div className="border-b border-border bg-[#080d17]/60 px-4 pt-4 sm:px-6">
        <div className="mb-1 flex items-center gap-1 text-[11px] text-subtle">
          <Link to="/" className="hover:text-foreground">Projects</Link>
          <ChevronRight className="size-3" />
          <span className="text-muted">{p.slug}</span>
        </div>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-full lg:basis-0">
            <div className="flex items-center gap-2.5">
              <h1 className="truncate text-xl font-semibold tracking-tight">{p.name}</h1>
              <StatusBadge status={p.status} />
            </div>
            <p className="mt-1 line-clamp-2 max-w-3xl sm:line-clamp-1 text-[13px] text-muted" title={p.assignment}>{p.description || p.assignment}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-subtle">
              <span className="flex min-w-0 items-center gap-1 break-all"><FolderGit2 className="size-3 shrink-0" />{p.repoOrigin === "new" ? (p.sourcePath ?? "new repository") : p.repoOrigin === "cloned" ? p.repositoryUrl : p.sourcePath}</span>
              {p.adapter && <span>adapter <span className="font-mono text-muted">{p.adapter}</span></span>}
              {p.homeWorkerId && <span>home worker <span className="font-mono text-muted">{p.homeWorkerId}</span></span>}
              <span>updated {formatAgo(p.updatedAt, now)}</span>
              <span className="flex items-center gap-2">
                <span className="w-28"><Progress value={p.progress * 100} barClassName={TONE_CLASSES[toneOf(p.status)].bar} label="Project progress" /></span>
                <span className="font-mono">{Math.round(p.progress * 100)}%</span>
              </span>
            </div>
          </div>
          <ProjectControls project={p} />
        </div>
        <div className="mt-3">
          <PhaseStepper phase={p.phase} status={p.status} />
        </div>
        <Tabs value={activeTab} onValueChange={(v) => navigate(`/projects/${id}/${v}${selectedTask ? `?task=${selectedTask}` : ""}`)}>
          <TabsList ref={tabsRef} className="mt-2 -mb-px max-sm:-mx-4 max-sm:px-2">
            {TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                <t.icon /> {t.label}
                {t.id === "board" && <span className="rounded bg-surface-3 px-1 font-mono text-[10px] text-muted">{data.tasks.length}</span>}
                {t.id === "quality" && data.findings.filter((f) => f.status === "open" && f.blocking).length > 0 && (
                  <span className="rounded bg-red-500/20 px-1 font-mono text-[10px] text-red-300">{data.findings.filter((f) => f.status === "open" && f.blocking).length}</span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {p.blocker && (
        <div className="mx-4 mt-4 sm:mx-6 rounded-md border border-red-500/30 bg-red-500/8 px-4 py-2.5 text-[13px] text-red-200" role="alert">
          <span className="font-semibold text-red-300">Blocked: </span>
          {p.blocker}
        </div>
      )}

      {p.phase === "DELIVERY" && Boolean(p.counters?.awaitingDeliveryApproval) && !p.counters?.deliveryApprovedAt && (
        <div className="mx-4 mt-4 sm:mx-6 rounded-md border border-emerald-500/30 bg-emerald-500/8 px-4 py-2.5 text-[13px] text-emerald-100" role="status">
          <span className="font-semibold text-emerald-300">Awaiting delivery approval: </span>
          the work is finished on <span className="font-mono">studio/integration</span>; the main branch stays unchanged until you click <strong>Approve delivery</strong>.
        </div>
      )}

      <div className="flex-1 p-4 sm:px-6 sm:pb-6">
        <Tabs value={activeTab}>
          <TabsContent value="mission"><MissionControl data={data} onOpenTask={openTask} selectedTask={selectedTask} /></TabsContent>
          <TabsContent value="agents"><AgentMonitor data={data} onOpenTask={openTask} /></TabsContent>
          <TabsContent value="board"><TaskBoard data={data} onOpenTask={openTask} selectedTask={selectedTask} /></TabsContent>
          <TabsContent value="quality"><QualityCenter data={data} onOpenTask={openTask} /></TabsContent>
          <TabsContent value="artifacts"><ArtifactsTab data={data} /></TabsContent>
          <TabsContent value="history"><HistoryTab data={data} onOpenTask={openTask} /></TabsContent>
        </Tabs>
      </div>

      <TaskDrawer data={data} taskId={selectedTask} onClose={() => openTask(null)} />
    </div>
  );
}
