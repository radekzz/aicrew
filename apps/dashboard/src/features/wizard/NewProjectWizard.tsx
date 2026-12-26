import { useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, ChevronLeft, ChevronRight, FileText, FolderGit2, Image as ImageIcon, Loader2, PlugZap, Rocket, Settings2, ShieldCheck, Sparkles, Trash2, Upload } from "lucide-react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { LineListInput, TagInput } from "@/components/shared/ListInputs";
import { ProviderOrderEditor } from "@/components/shared/ProviderOrderEditor";
import { api } from "@/lib/api";
import { KNOWN_PROVIDERS, type NewProjectInput, type Project, type McpServer, type ReferenceFile, type StudioSettings, type WorkflowProfile } from "@/lib/types";
import { cn, errorMessage, formatBytes, readFileAsBase64, readFileAsText } from "@/lib/utils";

const STEPS = [
  { id: "assignment", label: "Assignment", icon: Sparkles },
  { id: "sources", label: "Sources", icon: FolderGit2 },
  { id: "requirements", label: "Requirements", icon: FileText },
  { id: "execution", label: "Execution", icon: Settings2 },
  { id: "review", label: "Review", icon: Rocket },
] as const;

const MAX_REF_BYTES = 6 * 1024 * 1024;

interface RefItem extends ReferenceFile {
  size: number;
  kind: "text" | "image";
}

interface State {
  name: string;
  assignment: string;
  sourceMode: "new" | "repo" | "local";
  repositoryUrl: string;
  localPath: string;
  directory: string;
  references: RefItem[];
  preferredTechnologies: string[];
  targetPlatforms: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  autonomy: {
    maxTaskAttempts: number;
    maxReviewCycles: number;
    maxQualityCycles: number;
    maxTasks: number;
    agentTimeoutMinutes: number;
    allowNetworkForAgents: boolean;
    allowInstallScripts: boolean;
  };
  providerPreferences: string[];
  disabledProviders: string[];
  maxParallelTasks: number;
  commands: { install: string; build: string; test: string; lint: string; preview: string };
  workflow: string;
  maxAcceptanceCycles: number;
  /** null = every connected MCP server; otherwise only these. */
  mcpServers: string[] | null;
  autoStart: boolean;
  deliveryRequiresApproval: boolean;
}

const INITIAL: State = {
  name: "",
  assignment: "",
  sourceMode: "new",
  repositoryUrl: "",
  localPath: "",
  directory: "",
  mcpServers: null,
  references: [],
  preferredTechnologies: [],
  targetPlatforms: [],
  constraints: [],
  acceptanceCriteria: [],
  autonomy: { maxTaskAttempts: 4, maxReviewCycles: 3, maxQualityCycles: 4, maxTasks: 24, agentTimeoutMinutes: 45, allowNetworkForAgents: true, allowInstallScripts: true },
  providerPreferences: [...KNOWN_PROVIDERS],
  disabledProviders: [],
  maxParallelTasks: 2,
  commands: { install: "", build: "", test: "", lint: "", preview: "" },
  workflow: "standard",
  maxAcceptanceCycles: 2,
  autoStart: true,
  deliveryRequiresApproval: false,
};

const isImage = (f: File) => f.type.startsWith("image/");

function buildInput(s: State): NewProjectInput {
  const commands = Object.fromEntries(Object.entries(s.commands).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
  const input: NewProjectInput = {
    name: s.name.trim(),
    assignment: s.assignment.trim(),
    references: s.references.map(({ name, content, encoding, mimeType }) => ({ name, content, encoding, ...(mimeType ? { mimeType } : {}) })),
    settings: {
      ...(s.mcpServers ? { mcpServers: s.mcpServers } : {}),
      preferredTechnologies: s.preferredTechnologies,
      targetPlatforms: s.targetPlatforms,
      constraints: s.constraints,
      acceptanceCriteria: s.acceptanceCriteria.map((c) => c.trim()).filter(Boolean),
      providerPreferences: s.providerPreferences,
      disabledProviders: s.disabledProviders,
      maxParallelTasks: s.maxParallelTasks,
      autonomy: { ...s.autonomy, maxAcceptanceCycles: s.maxAcceptanceCycles },
      commands,
      deliveryRequiresApproval: s.deliveryRequiresApproval,
    },
    workflow: s.workflow,
    autoStart: s.autoStart,
  };
  if (s.sourceMode === "repo" && s.repositoryUrl.trim()) input.repositoryUrl = s.repositoryUrl.trim();
  if (s.sourceMode === "local" && s.localPath.trim()) input.localPath = s.localPath.trim();
  if (s.sourceMode === "new" && s.directory.trim()) input.directory = s.directory.trim();
  return input;
}

export default function NewProjectWizard({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [step, setStep] = useState(0);
  const [s, setS] = useState<State>(INITIAL);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const set = <K extends keyof State>(k: K, v: State[K]) => setS((prev) => ({ ...prev, [k]: v }));

  const valid = s.name.trim().length > 0 && s.assignment.trim().length > 0;
  const sourceValid = s.sourceMode === "new" || (s.sourceMode === "repo" ? s.repositoryUrl.trim() : s.localPath.trim());

  const submit = async () => {
    setTouched(true);
    if (!valid) {
      setStep(0);
      return;
    }
    if (!sourceValid) {
      setStep(1);
      toast.error(s.sourceMode === "repo" ? "Enter the repository URL or choose “New repository”." : "Enter the local path or choose “New repository”.");
      return;
    }
    setBusy(true);
    try {
      const p = await api.post<Project>("/api/projects", buildInput(s));
      toast.success(`Project “${p.name}” created${s.autoStart ? " and started" : " as draft"}`);
      void qc.invalidateQueries({ queryKey: ["overview"] });
      onOpenChange(false);
      navigate(`/projects/${p.id}`);
    } catch (e) {
      toast.error(`Could not create project: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const next = () => {
    if (step === 0 && !valid) {
      setTouched(true);
      return;
    }
    setStep((x) => Math.min(x + 1, STEPS.length - 1));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        wide
        className="h-[min(780px,92dvh)] max-h-[92dvh]"
        title="New project"
        description="Only a name and a plain-language assignment are required - everything else is optional and can be changed later."
        footer={
          <>
            <div className="mr-auto flex items-center gap-2 text-xs text-muted max-sm:w-full max-sm:pb-1">
              <Switch id="autostart" checked={s.autoStart} onCheckedChange={(v) => set("autoStart", v)} />
              <label htmlFor="autostart" className="cursor-pointer">Start immediately</label>
            </div>
            {step > 0 && (
              <Button variant="ghost" onClick={() => setStep((x) => x - 1)}>
                <ChevronLeft /> Back
              </Button>
            )}
            {step < STEPS.length - 1 && (
              <Button variant="secondary" onClick={next}>
                Next <ChevronRight />
              </Button>
            )}
            <Button onClick={submit} disabled={busy}>
              {busy ? <Loader2 className="animate-spin" /> : <Rocket />}
              {s.autoStart ? "Create & start" : "Create draft"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:gap-6">
          <nav aria-label="Wizard steps" className="shrink-0 sm:w-40">
            <ol className="flex justify-between gap-1 sm:block sm:space-y-1">
              {STEPS.map((st, i) => (
                <li key={st.id}>
                  <button
                    type="button"
                    onClick={() => (i === 0 || valid ? setStep(i) : setTouched(true))}
                    aria-current={i === step ? "step" : undefined}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors cursor-pointer pointer-coarse:min-h-10",
                      i === step ? "bg-sky-500/10 text-sky-200" : "text-muted hover:bg-surface-2 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold",
                        i < step ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-300" : i === step ? "border-sky-400 text-sky-300" : "border-border-strong",
                      )}
                    >
                      {i < step ? <Check className="size-3" /> : i + 1}
                    </span>
                    <span className={i === step ? undefined : "max-sm:sr-only"}>{st.label}</span>
                  </button>
                </li>
              ))}
            </ol>
          </nav>

          <div className="min-w-0 flex-1">
            {step === 0 && <AssignmentStep s={s} set={set} touched={touched} />}
            {step === 1 && <SourcesStep s={s} set={set} />}
            {step === 2 && <RequirementsStep s={s} set={set} />}
            {step === 3 && <ExecutionStep s={s} set={set} setS={setS} />}
            {step === 4 && <ReviewStep s={s} />}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

type Setter = <K extends keyof State>(k: K, v: State[K]) => void;

/** Client-side preview of the server's slugify (the server also de-duplicates with -2, -3...). */
function previewSlug(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
}

function useStudioSettings() {
  return useQuery({ queryKey: ["settings"], queryFn: () => api.get<StudioSettings>("/api/settings"), staleTime: 30_000 });
}

function defaultFolder(root: string | undefined, name: string): string {
  return root ? `${root.replace(/\/+$/, "")}/${previewSlug(name)}` : "";
}

function Field({ label, htmlFor, hint, children, error }: { label: ReactNode; htmlFor?: string; hint?: ReactNode; children: ReactNode; error?: string | null }) {
  return (
    <div>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {error ? <p className="mt-1 text-[11px] text-red-300">{error}</p> : hint ? <FieldHint>{hint}</FieldHint> : null}
    </div>
  );
}

function NewFolderField({ s, set }: { s: State; set: Setter }) {
  const settings = useStudioSettings();
  const root = settings.data?.active ? settings.data.projectsDir : undefined;
  return (
    <div className="mt-3">
      <Field
        label="Project folder"
        htmlFor="np-dir"
        hint={<>Leave empty to create <span className="font-mono">{defaultFolder(root, s.name) || "<projects root>/<name>"}</span> (a free name is picked if it exists). The projects root is set in System → Studio settings.</>}
      >
        <Input id="np-dir" value={s.directory} onChange={(e) => set("directory", e.target.value)} placeholder={defaultFolder(root, s.name) || "/absolute/path/to/new-folder"} className="font-mono" />
      </Field>
    </div>
  );
}

function AssignmentStep({ s, set, touched }: { s: State; set: Setter; touched: boolean }) {
  return (
    <div className="space-y-4">
      <Field label="Project name *" htmlFor="np-name" error={touched && !s.name.trim() ? "A name is required." : null}>
        <Input id="np-name" autoFocus value={s.name} maxLength={120} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Habit tracker PWA" />
      </Field>
      <Field
        label="Assignment *"
        htmlFor="np-assignment"
        error={touched && !s.assignment.trim() ? "Describe what should be built." : null}
        hint="Write it like you would brief a senior team: goal, users, key features, anything that must or must not happen. The analysis agent turns it into requirements and acceptance criteria."
      >
        <Textarea
          id="np-assignment"
          value={s.assignment}
          maxLength={50_000}
          onChange={(e) => set("assignment", e.target.value)}
          className="min-h-64 font-[450]"
          placeholder={"Build a small web app where I can track daily habits.\n- Add / archive habits\n- Mark today as done, show a 30 day streak heatmap\n- Works offline, data stays in the browser"}
        />
      </Field>
      <div className="text-right text-[11px] text-subtle">{s.assignment.length.toLocaleString()} / 50,000</div>
    </div>
  );
}

function SourcesStep({ s, set }: { s: State; set: Setter }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const shotRef = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);

  const addFiles = async (files: FileList | null, forceImage = false) => {
    if (!files?.length) return;
    setReading(true);
    const out: RefItem[] = [];
    for (const f of Array.from(files)) {
      if (f.size > MAX_REF_BYTES) {
        toast.error(`${f.name} is larger than ${formatBytes(MAX_REF_BYTES)} and was skipped`);
        continue;
      }
      try {
        if (isImage(f) || forceImage) {
          out.push({ name: f.name, content: await readFileAsBase64(f), encoding: "base64", mimeType: f.type || "image/png", size: f.size, kind: "image" });
        } else {
          out.push({ name: f.name, content: await readFileAsText(f), encoding: "utf8", mimeType: f.type || undefined, size: f.size, kind: "text" });
        }
      } catch (e) {
        toast.error(`Could not read ${f.name}: ${errorMessage(e)}`);
      }
    }
    setReading(false);
    const existing = new Set(s.references.map((r) => r.name));
    set("references", [...s.references, ...out.filter((r) => !existing.has(r.name))]);
  };

  const modes = [
    { id: "new", title: "New repository", text: "The studio creates and owns a fresh git repository." },
    { id: "repo", title: "Clone repository", text: "Clone an existing remote (https or ssh URL)." },
    { id: "local", title: "Import local directory", text: "Work on a directory on the worker machine." },
  ] as const;

  return (
    <div className="space-y-5">
      <div>
        <Label>Codebase</Label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Codebase source">
          {modes.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={s.sourceMode === m.id}
              onClick={() => set("sourceMode", m.id)}
              className={cn(
                "rounded-md border p-3 text-left transition-colors cursor-pointer",
                s.sourceMode === m.id ? "border-sky-500/60 bg-sky-500/8" : "border-border-strong hover:bg-surface-2",
              )}
            >
              <div className="text-[13px] font-medium">{m.title}</div>
              <div className="mt-0.5 text-[11px] leading-snug text-muted">{m.text}</div>
            </button>
          ))}
        </div>
        {s.sourceMode === "new" && <NewFolderField s={s} set={set} />}
        {s.sourceMode === "repo" && (
          <div className="mt-3">
            <Field label="Repository URL" htmlFor="np-repo" hint="Credentials are never sent to agents; use a URL the worker can already access.">
              <Input id="np-repo" value={s.repositoryUrl} onChange={(e) => set("repositoryUrl", e.target.value)} placeholder="https://github.com/acme/app.git" className="font-mono" />
            </Field>
          </div>
        )}
        {s.sourceMode === "local" && (
          <div className="mt-3">
            <Field label="Local path" htmlFor="np-local" hint="Absolute path on the worker that will host the project.">
              <Input id="np-local" value={s.localPath} onChange={(e) => set("localPath", e.target.value)} placeholder="/Users/me/code/my-app" className="font-mono" />
            </Field>
          </div>
        )}
      </div>

      <div>
        <Label>Reference files, screenshots & assets</Label>
        <div
          className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border-strong bg-[#0a101b] px-4 py-5 text-center"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            void addFiles(e.dataTransfer.files);
          }}
        >
          <Upload className="size-5 text-subtle" />
          <p className="text-xs text-muted">Drop files here, or</p>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" onClick={() => fileRef.current?.click()} disabled={reading}>
              <FileText /> Add documents
            </Button>
            <Button size="sm" variant="secondary" onClick={() => shotRef.current?.click()} disabled={reading}>
              <ImageIcon /> Add screenshots
            </Button>
          </div>
          <p className="text-[11px] text-subtle">Text files are sent as UTF-8, images as base64. Max {formatBytes(MAX_REF_BYTES)} per file.</p>
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => (void addFiles(e.target.files), (e.target.value = ""))} />
          <input ref={shotRef} type="file" multiple accept="image/*" hidden onChange={(e) => (void addFiles(e.target.files, true), (e.target.value = ""))} />
        </div>
        {s.references.length > 0 && (
          <ul className="mt-2 divide-y divide-border rounded-md border border-border">
            {s.references.map((r) => (
              <li key={r.name} className="flex items-center gap-3 px-3 py-1.5">
                {r.kind === "image" ? (
                  <img src={`data:${r.mimeType};base64,${r.content}`} alt="" className="size-8 rounded border border-border object-cover" />
                ) : (
                  <FileText className="size-4 text-muted" />
                )}
                <span className="min-w-0 flex-1 truncate text-[13px]">{r.name}</span>
                <span className="text-[11px] text-subtle">{r.kind === "image" ? "screenshot" : "text"} · {formatBytes(r.size)}</span>
                <Button variant="ghost" size="icon-sm" aria-label={`Remove ${r.name}`} onClick={() => set("references", s.references.filter((x) => x.name !== r.name))}>
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function RequirementsStep({ s, set }: { s: State; set: Setter }) {
  return (
    <div className="space-y-4">
      <Field label="Preferred technologies" htmlFor="np-tech" hint="Leave empty and the architect picks a stack that fits the assignment.">
        <TagInput id="np-tech" value={s.preferredTechnologies} onChange={(v) => set("preferredTechnologies", v)} placeholder="Type and press Enter" suggestions={["TypeScript", "React", "Node.js", "Python", "Expo", "Godot"]} />
      </Field>
      <Field label="Target platforms" htmlFor="np-plat">
        <TagInput id="np-plat" value={s.targetPlatforms} onChange={(v) => set("targetPlatforms", v)} placeholder="Type and press Enter" suggestions={["web", "ios", "android", "desktop", "cli", "server"]} />
      </Field>
      <Field label="Technical constraints" htmlFor="np-con" hint="Hard rules: licences, no external services, performance budgets, coding standards…">
        <TagInput id="np-con" value={s.constraints} onChange={(v) => set("constraints", v)} placeholder="e.g. no paid APIs" />
      </Field>
      <div>
        <Label>Acceptance criteria</Label>
        <LineListInput value={s.acceptanceCriteria} onChange={(v) => set("acceptanceCriteria", v)} placeholder="A verifiable statement, e.g. “User can archive a habit”" addLabel="Add criterion" />
        <FieldHint>Your criteria are merged with the ones derived during requirements analysis; each one must be verified with evidence before delivery.</FieldHint>
      </div>
    </div>
  );
}

function NumberField({ label, value, onChange, min, max, hint, id }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; hint?: string; id: string }) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) onChange(Math.max(min, Math.min(max, Math.round(n))));
        }}
        className="font-mono"
      />
    </Field>
  );
}

function McpSection({ s, set }: { s: State; set: Setter }) {
  const q = useQuery({ queryKey: ["mcp"], queryFn: () => api.get<McpServer[]>("/api/mcp"), staleTime: 30_000 });
  const connected = (q.data ?? []).filter((m) => m.enabled);
  if (!connected.length) return null;
  const selected = s.mcpServers ?? connected.map((m) => m.name);
  const toggle = (name: string) => set("mcpServers", selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name]);
  return (
    <section>
      <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
        <PlugZap className="size-3.5" /> MCP tools for this project
      </h4>
      <div className="flex flex-wrap gap-2">
        {connected.map((m) => (
          <button key={m.name} type="button" role="checkbox" aria-checked={selected.includes(m.name)} onClick={() => toggle(m.name)} className={cn("cursor-pointer rounded-md border px-3 py-1.5 text-left text-[12.5px]", selected.includes(m.name) ? "border-sky-500/60 bg-sky-500/8" : "border-border-strong text-muted hover:bg-surface-2")}>
            <span className="font-mono">{m.name}</span>
            {m.description && <span className="ml-1.5 text-[11px] text-subtle">{m.description}</span>}
          </button>
        ))}
      </div>
      <FieldHint>Connected servers from the MCP page. Unselect the ones this project must not use.</FieldHint>
    </section>
  );
}

function ExecutionStep({ s, set, setS }: { s: State; set: Setter; setS: (fn: (p: State) => State) => void }) {
  const a = s.autonomy;
  const setA = <K extends keyof State["autonomy"]>(k: K, v: State["autonomy"][K]) => setS((p) => ({ ...p, autonomy: { ...p.autonomy, [k]: v } }));
  const workflows = useQuery({ queryKey: ["workflows"], queryFn: () => api.get<WorkflowProfile[]>("/api/workflows"), staleTime: 60_000 });
  // Choosing a profile pre-fills its budgets; any field can still be edited afterwards.
  const applyWorkflow = (w: WorkflowProfile) =>
    setS((p) => {
      const au = (w.settings.autonomy ?? {}) as Partial<State["autonomy"]> & { maxAcceptanceCycles?: number };
      const { maxAcceptanceCycles, ...rest } = au;
      return {
        ...p,
        workflow: w.id,
        maxParallelTasks: w.settings.maxParallelTasks ?? p.maxParallelTasks,
        maxAcceptanceCycles: maxAcceptanceCycles ?? p.maxAcceptanceCycles,
        autonomy: { ...p.autonomy, ...rest },
      };
    });
  return (
    <div className="space-y-5">
      <McpSection s={s} set={set} />
      {workflows.data && workflows.data.length > 0 && (
        <section>
          <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
            <Rocket className="size-3.5" /> Workflow profile
          </h4>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Workflow profile">
            {workflows.data.map((w) => (
              <button
                key={w.id}
                type="button"
                role="radio"
                aria-checked={s.workflow === w.id}
                onClick={() => applyWorkflow(w)}
                className={cn(
                  "rounded-md border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  s.workflow === w.id ? "border-primary bg-primary/10" : "border-border-strong hover:bg-surface-2",
                )}
              >
                <span className="block text-[13px] font-medium">{w.name}</span>
                <span className="block text-[11px] text-muted">{w.description}</span>
              </button>
            ))}
          </div>
        </section>
      )}
      <section>
        <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted">
          <ShieldCheck className="size-3.5" /> Autonomy budgets
        </h4>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <NumberField id="a1" label="Attempts per task" value={a.maxTaskAttempts} min={1} max={10} onChange={(n) => setA("maxTaskAttempts", n)} />
          <NumberField id="a2" label="Review cycles" value={a.maxReviewCycles} min={1} max={10} onChange={(n) => setA("maxReviewCycles", n)} />
          <NumberField id="a3" label="Quality cycles" value={a.maxQualityCycles} min={1} max={20} onChange={(n) => setA("maxQualityCycles", n)} />
          <NumberField id="a4" label="Max tasks" value={a.maxTasks} min={1} max={200} onChange={(n) => setA("maxTasks", n)} hint="Caps planner output (protects quotas)." />
          <NumberField id="a5" label="Agent timeout (min)" value={a.agentTimeoutMinutes} min={1} max={240} onChange={(n) => setA("agentTimeoutMinutes", n)} />
          <NumberField id="a6" label="Parallel tasks" value={s.maxParallelTasks} min={1} max={16} onChange={(n) => set("maxParallelTasks", n)} hint="Resource limit for this project." />
        </div>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex items-center justify-between gap-3 rounded-md border border-border-strong px-3 py-2">
            <span>
              <span className="block text-[13px]">Network access for agents</span>
              <span className="block text-[11px] text-muted">Package registries, documentation lookups</span>
            </span>
            <Switch checked={a.allowNetworkForAgents} onCheckedChange={(v) => setA("allowNetworkForAgents", v)} ariaLabel="Network access for agents" />
          </label>
          <label className="flex items-center justify-between gap-3 rounded-md border border-border-strong px-3 py-2">
            <span>
              <span className="block text-[13px]">Allow install scripts</span>
              <span className="block text-[11px] text-muted">npm postinstall etc. (sandboxed)</span>
            </span>
            <Switch checked={a.allowInstallScripts} onCheckedChange={(v) => setA("allowInstallScripts", v)} ariaLabel="Allow install scripts" />
          </label>
          <label className="sm:col-span-2 flex items-center justify-between gap-3 rounded-md border border-border-strong px-3 py-2">
            <span>
              <span className="block text-[13px]">Approve delivery before main changes</span>
              <span className="block text-[11px] text-muted">The finished work stays on studio/integration until you click Approve delivery. Studio commits on studio/* branches are always allowed.</span>
            </span>
            <Switch checked={s.deliveryRequiresApproval} onCheckedChange={(v) => set("deliveryRequiresApproval", v)} ariaLabel="Approve delivery before main changes" />
          </label>
        </div>
      </section>

      <section>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">Provider preferences</h4>
        <ProviderOrderEditor
          order={s.providerPreferences}
          disabled={s.disabledProviders}
          onChange={(order, disabled) => setS((p) => ({ ...p, providerPreferences: order, disabledProviders: disabled }))}
        />
        <FieldHint>Routing tries providers in this order and falls back automatically on rate limits or failures. Paid API providers stay disabled.</FieldHint>
      </section>

      <section>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted">Custom commands (optional)</h4>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(["install", "build", "test", "lint", "preview"] as const).map((k) => (
            <Field key={k} label={k} htmlFor={`cmd-${k}`}>
              <Input
                id={`cmd-${k}`}
                value={s.commands[k]}
                onChange={(e) => setS((p) => ({ ...p, commands: { ...p.commands, [k]: e.target.value } }))}
                placeholder={{ install: "pnpm install", build: "pnpm build", test: "pnpm test", lint: "pnpm lint", preview: "pnpm preview" }[k]}
                className="font-mono"
              />
            </Field>
          ))}
        </div>
        <FieldHint>Leave empty to let the project adapter detect commands automatically.</FieldHint>
      </section>
    </div>
  );
}

function ReviewStep({ s }: { s: State }) {
  const st = useStudioSettings().data;
  const root = st?.active ? st.projectsDir : undefined;
  const rows: Array<[string, ReactNode]> = [
    ["Name", s.name || <em className="text-red-300">missing</em>],
    ["Codebase", s.sourceMode === "new" ? `New repository in ${s.directory.trim() || defaultFolder(root, s.name) || "the studio workspace"}` : s.sourceMode === "repo" ? `Clone ${s.repositoryUrl || "(missing URL)"}` : `Import ${s.localPath || "(missing path)"}`],
    ["References", s.references.length ? `${s.references.length} file(s) · ${s.references.filter((r) => r.kind === "image").length} screenshot(s)` : "none"],
    ["Technologies", s.preferredTechnologies.join(", ") || "architect decides"],
    ["Platforms", s.targetPlatforms.join(", ") || "derived from assignment"],
    ["Constraints", s.constraints.join(", ") || "none"],
    ["Acceptance criteria", s.acceptanceCriteria.length ? `${s.acceptanceCriteria.length} provided` : "derived during analysis"],
    ["Providers", s.providerPreferences.filter((p) => !s.disabledProviders.includes(p)).join(" → ") || <em className="text-red-300">all disabled</em>],
    ["Workflow", s.workflow],
    ["Budgets", `${s.autonomy.maxTaskAttempts} attempts · ${s.autonomy.maxReviewCycles} review · ${s.autonomy.maxQualityCycles} quality cycles · ≤${s.autonomy.maxTasks} tasks · ${s.autonomy.agentTimeoutMinutes} min timeout`],
    ["Parallelism", `${s.maxParallelTasks} task(s) at once`],
    ["Delivery", s.deliveryRequiresApproval ? "Waits for your approval before main changes" : "Automatic"],
    ["Start", s.autoStart ? "Immediately after creation" : "Saved as draft"],
  ];
  return (
    <div>
      <dl className="divide-y divide-border rounded-md border border-border">
        {rows.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[104px_minmax(0,1fr)] gap-3 break-words px-3 py-2 sm:grid-cols-[160px_minmax(0,1fr)]">
            <dt className="text-xs text-muted">{k}</dt>
            <dd className="text-[13px]">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 rounded-md border border-border bg-[#0a101b] p-3">
        <div className="mb-1 text-[11px] uppercase tracking-wider text-subtle">Assignment</div>
        <p className="line-clamp-6 whitespace-pre-wrap text-[12.5px] text-[#c9d4e5]">{s.assignment || "—"}</p>
      </div>
    </div>
  );
}
