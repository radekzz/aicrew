import { useRef, useState } from "react";
import { FileText, Loader2, MessageSquarePlus, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useAction } from "@/lib/queries";
import type { ProjectBundle, ProjectInput } from "@/lib/types";
import { errorMessage, formatAgo, formatBytes, readFileAsText, useNow } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FieldHint, Label, Textarea } from "@/components/ui/input";
import { Card, CardHeader } from "@/components/ui/card";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
// Shared with the server (dependency-free module): names are sanitised and checked by the same rules.
import { INPUT_ATTACHMENT_EXTENSIONS, inputAttachmentNameProblem, sanitizeAttachmentName } from "@shared/attachment-names";

/** Mirrors the server limits (packages/shared INPUT_* constants). */
const MAX_TEXT = 20_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;

const DECISION_LABEL: Record<string, string> = {
  add_tasks: "tasks added",
  update_criteria: "criteria updated",
  replan: "replanned",
  no_change: "no change",
  needs_decision: "needs your decision",
  included_in_plan: "included in plan",
};

interface Attachment {
  /** Name sent to the server (sanitised). */
  name: string;
  original: string;
  content: string;
  size: number;
}

export function AddInputDialog({ projectId, projectStatus, onClose }: { projectId: string; projectStatus: string; onClose: () => void }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [reading, setReading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const total = files.reduce((n, f) => n + f.size, 0);

  const add = useAction({
    fn: () => api.post(`/api/projects/${projectId}/inputs`, { text: text.trim(), attachments: files.map(({ name, content }) => ({ name, content })) }),
    success: projectStatus === "paused" ? "Input saved - it is triaged after Resume" : "Input added - the crew triages it next",
    invalidate: [["project", projectId], ["overview"]],
    onSuccess: onClose,
  });

  const addFiles = async (list: FileList | null) => {
    if (!list?.length) return;
    setReading(true);
    const out: Attachment[] = [];
    let sum = total;
    for (const f of Array.from(list)) {
      const name = sanitizeAttachmentName(f.name);
      const problem = inputAttachmentNameProblem(name);
      if (problem) {
        toast.error(`${f.name}: ${problem}`);
        continue;
      }
      if (f.size > MAX_FILE_BYTES) {
        toast.error(`${f.name} is larger than ${formatBytes(MAX_FILE_BYTES)} and was skipped`);
        continue;
      }
      if (sum + f.size > MAX_TOTAL_BYTES) {
        toast.error(`${f.name}: attachments may total at most ${formatBytes(MAX_TOTAL_BYTES)}`);
        continue;
      }
      try {
        out.push({ name, original: f.name, content: await readFileAsText(f), size: f.size });
        sum += f.size;
      } catch (e) {
        toast.error(`Could not read ${f.name}: ${errorMessage(e)}`);
      }
    }
    setReading(false);
    const existing = new Set(files.map((x) => x.name.toLowerCase()));
    setFiles([...files, ...out.filter((x) => !existing.has(x.name.toLowerCase()))]);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title="Add input"
        description="New requirements, changes or answers for the crew. Running work continues; an agent triages the input and adds tasks, updates acceptance criteria, replans or asks you a question."
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button onClick={() => add.mutate()} disabled={!text.trim() || add.isPending || reading}>
              {add.isPending ? <Loader2 className="animate-spin" /> : <MessageSquarePlus />} Add input
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <Label htmlFor="input-text">Input</Label>
            <Textarea
              id="input-text"
              autoFocus
              value={text}
              maxLength={MAX_TEXT}
              onChange={(e) => setText(e.target.value)}
              className="min-h-36"
              placeholder="e.g. Also export the board as CSV. Or: the answer to the question is option B."
            />
            <FieldHint>
              {text.length}/{MAX_TEXT} · saved to the project memory at once, so every later agent sees it
              {projectStatus === "completed" ? " · the finished project is reopened" : ""}
              {projectStatus === "blocked" ? " · the blocked project is resumed (blocked tasks are re-queued, like Retry)" : ""}
              {projectStatus === "paused" ? " · triaged after Resume" : ""}
            </FieldHint>
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()} disabled={reading}>
                {reading ? <Loader2 className="animate-spin" /> : <Paperclip />} Attach text files
              </Button>
              <span className="text-[11px] text-subtle">Markdown, text, JSON, CSV, YAML, XML, source code · max {formatBytes(MAX_FILE_BYTES)} each, {formatBytes(MAX_TOTAL_BYTES)} total</span>
            </div>
            <input ref={fileRef} type="file" multiple hidden accept={INPUT_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(",")} onChange={(e) => (void addFiles(e.target.files), (e.target.value = ""))} />
            {files.length > 0 && (
              <ul className="mt-2 space-y-1">
                {files.map((f) => (
                  <li key={f.name} className="flex items-center gap-2 rounded border border-border px-2 py-1 text-[12px]">
                    <FileText className="size-3.5 text-subtle" />
                    <span className="min-w-0 flex-1 truncate font-mono" title={f.original !== f.name ? `${f.original} is sent as ${f.name}` : f.name}>
                      {f.name}
                      {f.original !== f.name && <span className="ml-1.5 font-sans text-[11px] text-subtle">(from {f.original})</span>}
                    </span>
                    <span className="text-[11px] text-subtle">{formatBytes(f.size)}</span>
                    <Button variant="ghost" size="icon-sm" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((x) => x.name !== f.name))}>
                      <X />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The project's user inputs with their triage outcome; resulting tasks open the task drawer. */
export function InputsPanel({ data, onOpenTask }: { data: ProjectBundle; onOpenTask: (id: string) => void }) {
  const now = useNow(15_000);
  const inputs = [...(data.inputs ?? [])].sort((a, b) => b.seq - a.seq);
  const byKey = new Map(data.tasks.map((t) => [t.key, t]));
  return (
    <Card className="flex max-h-96 flex-col">
      <CardHeader title="Inputs" icon={<MessageSquarePlus />} description="Inputs you added after the assignment and how the crew reacted" actions={<span className="font-mono text-[11px] text-subtle">{inputs.length}</span>} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {inputs.length ? (
          inputs.map((i) => <InputRow key={i.id} input={i} now={now} byKey={byKey} onOpenTask={onOpenTask} />)
        ) : (
          <EmptyState compact icon={<MessageSquarePlus />} title="No inputs yet" description="Use Add input to give the crew new requirements or answers without replanning everything." />
        )}
      </div>
    </Card>
  );
}

function InputRow({ input: i, now, byKey, onOpenTask }: { input: ProjectInput; now: number; byKey: Map<string, { id: string }>; onOpenTask: (id: string) => void }) {
  return (
    <div className="border-b border-border/60 px-3 py-2 last:border-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[11px] text-subtle">#{i.seq}</span>
        <StatusBadge status={i.status} />
        {i.decision && <Chip>{DECISION_LABEL[i.decision] ?? i.decision}</Chip>}
        {i.attachments.length > 0 && (
          <span className="flex items-center gap-1 text-[11px] text-subtle" title={i.attachments.map((a) => a.name).join(", ")}>
            <Paperclip className="size-3" /> {i.attachments.length}
          </span>
        )}
        {i.triageTaskId && (
          <button type="button" className="text-[11px] text-sky-300 hover:underline cursor-pointer" onClick={() => onOpenTask(i.triageTaskId!)}>
            triage
          </button>
        )}
        <span className="ml-auto text-[10.5px] text-subtle">{formatAgo(i.createdAt, now)}</span>
      </div>
      <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[12.5px] text-[#cdd6e4]" title={i.text}>{i.text}</p>
      {i.status === "needs_decision" && i.question && (
        <div className="mt-1.5 rounded border border-violet-500/30 bg-violet-500/8 px-2 py-1 text-[12px] text-violet-200">
          <span className="font-semibold text-violet-300">Needs your decision: </span>
          {i.question} <span className="text-violet-300/80">(answer with Add input)</span>
        </div>
      )}
      {i.summary && <p className="mt-1 text-[11.5px] text-muted">{i.summary}</p>}
      {i.error && <p className="mt-1 text-[11.5px] text-red-300">{i.error}</p>}
      {i.taskKeys.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {i.taskKeys.map((k) => {
            const t = byKey.get(k);
            return t ? (
              <button key={k} type="button" onClick={() => onOpenTask(t.id)} className="cursor-pointer">
                <Chip className="hover:border-sky-500/50 hover:text-sky-300">{k}</Chip>
              </button>
            ) : (
              <Chip key={k}>{k}</Chip>
            );
          })}
        </div>
      )}
    </div>
  );
}
