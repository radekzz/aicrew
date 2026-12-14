import { useState } from "react";
import { useNavigate } from "react-router";
import { Ban, CheckCheck, Download, GitBranchPlus, Loader2, MessageSquarePlus, Pause, Play, RotateCcw, Settings2, Trash2 } from "lucide-react";
import { api, downloadAuthenticated } from "@/lib/api";
import { useAction } from "@/lib/queries";
import { KNOWN_PROVIDERS, type ProjectSummary } from "@/lib/types";
import { errorMessage } from "@/lib/utils";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { Tooltip } from "@/components/ui/tooltip";
import { Switch } from "@/components/ui/switch";
import { ProviderOrderEditor } from "@/components/shared/ProviderOrderEditor";
import { LineListInput } from "@/components/shared/ListInputs";
import { AddInputDialog } from "./ProjectInputs";

export function ProjectControls({ project: p }: { project: ProjectSummary }) {
  const key = [["project", p.id], ["overview"]];
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [replanOpen, setReplanOpen] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const navigate = useNavigate();

  const start = useAction({ fn: () => api.post(`/api/projects/${p.id}/start`), success: "Project started", invalidate: key });
  const pause = useAction({ fn: () => api.post(`/api/projects/${p.id}/pause`), success: "Paused - running executions finish, no new tasks start", invalidate: key });
  const resume = useAction({ fn: () => api.post(`/api/projects/${p.id}/resume`), success: p.status === "blocked" ? "Retrying blocked work with fresh budgets" : "Project resumed", invalidate: key });
  const cancel = useAction({ fn: () => api.post(`/api/projects/${p.id}/cancel`), success: "Project cancelled", invalidate: key, onSuccess: () => setConfirmCancel(false) });
  const del = useAction({
    fn: () => api.del(`/api/projects/${p.id}`),
    success: "Project records deleted",
    invalidate: [["overview"]],
    onSuccess: () => {
      setConfirmDelete(false);
      navigate("/");
    },
  });

  const doExport = async () => {
    setExporting(true);
    try {
      await downloadAuthenticated(`/api/projects/${p.id}/export`, `${p.slug}-export.json`);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  const approve = useAction({ fn: () => api.post(`/api/projects/${p.id}/approve-delivery`), success: "Delivery approved: the main branch will be updated", invalidate: key });
  const awaitingApproval = p.phase === "DELIVERY" && Boolean(p.counters?.awaitingDeliveryApproval) && !p.counters?.deliveryApprovedAt;
  const busy = start.isPending || pause.isPending || resume.isPending;
  const finished = p.status === "completed" || p.status === "cancelled";

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {p.status === "draft" && (
        <Button size="sm" onClick={() => start.mutate()} disabled={busy}>
          {start.isPending ? <Loader2 className="animate-spin" /> : <Play />} Start
        </Button>
      )}
      {p.status === "running" && (
        <Tooltip content="Stops new tasks from starting; running executions finish safely.">
          <Button size="sm" variant="secondary" onClick={() => pause.mutate()} disabled={busy}>
            {pause.isPending ? <Loader2 className="animate-spin" /> : <Pause />} Pause
          </Button>
        </Tooltip>
      )}
      {awaitingApproval && (
        <Tooltip content="The work is on studio/integration; approving lets delivery update the main branch.">
          <Button size="sm" variant="success" onClick={() => approve.mutate()} disabled={approve.isPending}>
            {approve.isPending ? <Loader2 className="animate-spin" /> : <CheckCheck />} Approve delivery
          </Button>
        </Tooltip>
      )}
      {(p.status === "paused" || p.status === "blocked") && (
        <Tooltip content={p.status === "blocked" ? "Re-queue blocked tasks with fresh retry budgets" : "Continue scheduling tasks"}>
          <Button size="sm" variant={p.status === "blocked" ? "default" : "success"} onClick={() => resume.mutate()} disabled={busy}>
            {resume.isPending ? <Loader2 className="animate-spin" /> : p.status === "blocked" ? <RotateCcw /> : <Play />} {p.status === "blocked" ? "Retry" : "Resume"}
          </Button>
        </Tooltip>
      )}
      {p.status !== "cancelled" && (
        <Tooltip content="Give the crew new requirements, changes or answers; running work continues and an agent triages the input.">
          <Button size="sm" variant="outline" onClick={() => setInputOpen(true)}>
            <MessageSquarePlus /> Add input
          </Button>
        </Tooltip>
      )}
      {!finished && p.status !== "draft" && (
        <Button size="sm" variant="outline" onClick={() => setReplanOpen(true)}>
          <GitBranchPlus /> Replan
        </Button>
      )}
      <Button size="sm" variant="outline" onClick={() => setSettingsOpen(true)}>
        <Settings2 /> Settings
      </Button>
      <Button size="sm" variant="outline" onClick={doExport} disabled={exporting} aria-label="Export project as JSON">
        {exporting ? <Loader2 className="animate-spin" /> : <Download />} Export
      </Button>
      {!finished && (
        <Button size="sm" variant="destructive-outline" onClick={() => setConfirmCancel(true)}>
          <Ban /> Cancel
        </Button>
      )}
      {p.status !== "running" && (
        <Tooltip content="Delete studio records (repository is kept)">
          <Button size="icon-sm" variant="ghost" aria-label="Delete project" onClick={() => setConfirmDelete(true)}>
            <Trash2 />
          </Button>
        </Tooltip>
      )}

      <Dialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <DialogContent
          title={`Cancel “${p.name}”?`}
          description="All pending and running tasks are cancelled. Completed work and the repository stay intact."
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmCancel(false)}>Keep running</Button>
              <Button variant="destructive" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
                {cancel.isPending && <Loader2 className="animate-spin" />} Cancel project
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-muted">Running agent executions receive a cancel signal on their next heartbeat. This cannot be undone, but individual tasks can be retried later.</p>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent
          title={`Delete “${p.name}”?`}
          description="Removes the project's studio records (tasks, executions, events, findings)."
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Keep</Button>
              <Button variant="destructive" onClick={() => del.mutate()} disabled={del.isPending}>
                {del.isPending && <Loader2 className="animate-spin" />} Delete records
              </Button>
            </>
          }
        >
          <p className="text-[13px] text-muted">The git repository and the workspace on the worker are left untouched. Export the project first if you want to keep its history.</p>
        </DialogContent>
      </Dialog>

      {inputOpen && <AddInputDialog projectId={p.id} projectStatus={p.status} onClose={() => setInputOpen(false)} />}
      {replanOpen && <ReplanDialog projectId={p.id} onClose={() => setReplanOpen(false)} />}
      {settingsOpen && <SettingsDialog project={p} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

function ReplanDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [reason, setReason] = useState("");
  const replan = useAction({
    fn: () => api.post(`/api/projects/${projectId}/replan`, { reason: reason.trim() }),
    success: "Replanning requested",
    invalidate: [["project", projectId]],
    onSuccess: onClose,
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Replan project"
        description="The planner re-evaluates remaining work with your reason as new input. Completed tasks are kept."
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button onClick={() => replan.mutate()} disabled={!reason.trim() || replan.isPending}>
              {replan.isPending ? <Loader2 className="animate-spin" /> : <GitBranchPlus />} Replan
            </Button>
          </>
        }
      >
        <Label htmlFor="replan-reason">Reason / new direction</Label>
        <Textarea id="replan-reason" autoFocus value={reason} maxLength={4000} onChange={(e) => setReason(e.target.value)} className="min-h-32" placeholder="e.g. Drop the admin panel, focus on offline support first." />
        <FieldHint>{reason.length}/4000</FieldHint>
      </DialogContent>
    </Dialog>
  );
}

function SettingsDialog({ project: p, onClose }: { project: ProjectSummary; onClose: () => void }) {
  const s = p.settings;
  const initialOrder = [...s.providerPreferences, ...KNOWN_PROVIDERS.filter((x) => !s.providerPreferences.includes(x))];
  const [order, setOrder] = useState<string[]>(initialOrder);
  const [disabled, setDisabled] = useState<string[]>(s.disabledProviders ?? []);
  const [parallel, setParallel] = useState(s.maxParallelTasks);
  const [maxTasks, setMaxTasks] = useState(s.autonomy.maxTasks);
  const [approval, setApproval] = useState(Boolean(s.deliveryRequiresApproval));
  const [constraints, setConstraints] = useState<string[]>(s.constraints ?? []);
  const save = useAction({
    fn: () =>
      api.patch(`/api/projects/${p.id}/settings`, {
        providerPreferences: order,
        disabledProviders: disabled,
        maxParallelTasks: parallel,
        autonomy: { maxTasks },
        deliveryRequiresApproval: approval,
        constraints: constraints.map((c) => c.trim()).filter(Boolean),
      }),
    success: "Settings saved - applied to newly scheduled tasks",
    invalidate: [["project", p.id], ["overview"]],
    onSuccess: onClose,
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Project settings"
        description="Provider routing and resource limits. Changes apply to tasks scheduled from now on."
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button onClick={() => save.mutate()} disabled={save.isPending || order.every((x) => disabled.includes(x))}>
              {save.isPending && <Loader2 className="animate-spin" />} Save settings
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div>
            <Label>Provider preferences</Label>
            <ProviderOrderEditor order={order} disabled={disabled} onChange={(o, d) => (setOrder(o), setDisabled(d))} />
            {order.every((x) => disabled.includes(x)) && <p className="mt-1 text-[11px] text-red-300">At least one provider must stay enabled.</p>}
          </div>
          <div className="max-w-48">
            <Label htmlFor="max-par">Max parallel tasks</Label>
            <Input id="max-par" type="number" min={1} max={16} value={parallel} onChange={(e) => setParallel(Math.max(1, Math.min(16, Math.round(Number(e.target.value) || 1))))} className="font-mono" />
          </div>
          <div className="max-w-48">
            <Label htmlFor="max-tasks">Max tasks</Label>
            <Input id="max-tasks" type="number" min={1} max={200} value={maxTasks} onChange={(e) => setMaxTasks(Math.max(1, Math.min(200, Math.round(Number(e.target.value) || 1))))} className="font-mono" />
            <FieldHint>Caps planner output. After raising it, Resume or Replan a blocked project.</FieldHint>
          </div>
          <div>
            <Label>Constraints</Label>
            <LineListInput value={constraints} onChange={setConstraints} placeholder="e.g. No external runtime dependencies" addLabel="Add" />
            <FieldHint>Shown to every agent in its prompt from the next task on.</FieldHint>
          </div>
          <label className="flex items-center justify-between gap-3 rounded-md border border-border-strong px-3 py-2">
            <span>
              <span className="block text-[13px]">Approve delivery before main changes</span>
              <span className="block text-[11px] text-muted">Delivery leaves the main branch unchanged until you click Approve delivery. Studio commits on studio/* branches are internal.</span>
            </span>
            <Switch checked={approval} onCheckedChange={setApproval} ariaLabel="Approve delivery before main changes" />
          </label>
          <div className="rounded-md border border-border bg-[#0a101b] p-3 text-[11.5px] text-muted">
            Autonomy budgets: {s.autonomy.maxTaskAttempts} attempts/task · {s.autonomy.maxReviewCycles} review cycles · {s.autonomy.maxQualityCycles} quality cycles · {s.autonomy.agentTimeoutMinutes} min agent timeout · network {s.autonomy.allowNetworkForAgents ? "allowed" : "blocked"}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
