import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import { FileText, ImageOff, Loader2, MessageSquarePlus, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { api, fetchImage } from "@/lib/api";
import { useAction } from "@/lib/queries";
import type { ProjectBundle, ProjectInput } from "@/lib/types";
import { errorMessage, formatAgo, formatBytes, readFileAsBase64, readFileAsText, useNow } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FieldHint, Label, Textarea } from "@/components/ui/input";
import { Card, CardHeader } from "@/components/ui/card";
import { Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
// Shared with the server (dependency-free module): names are sanitised and checked by the same rules.
import {
  imageTypeOfName,
  INPUT_ATTACHMENT_EXTENSIONS,
  INPUT_IMAGE_EXTENSIONS,
  INPUT_IMAGE_MAX_BYTES,
  INPUT_IMAGES_MAX_COUNT,
  INPUT_IMAGES_TOTAL_MAX_BYTES,
  inputAttachmentNameProblem,
  isImageAttachmentName,
  sanitizeAttachmentName,
  sniffImageType,
  uniqueAttachmentName,
} from "@shared/attachment-names";

/** Mirrors the server limits of texts (packages/shared INPUT_* constants); image limits are imported. */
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
  /** Text, or base64 for images. */
  content: string;
  size: number;
  image: boolean;
}

/** Files of a paste; empty when the clipboard holds text that should be pasted as text (e.g. cells, which also carry a picture). */
function pastedFiles(data: DataTransfer): File[] {
  const files = Array.from(data.files);
  const names = new Set(files.map((f) => f.name));
  const lines = data.getData("text/plain").split(/[\r\n]+/).filter(Boolean);
  // Files copied in a file manager put their own names on the clipboard as text.
  return lines.every((l) => names.has(l.split(/[\\/]/).pop()!)) ? files : [];
}

export function AddInputDialog({ projectId, projectStatus, onClose }: { projectId: string; projectStatus: string; onClose: () => void }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  /** Running reads: a second paste may start before the first one is read. */
  const [pendingReads, setPendingReads] = useState(0);
  const reading = pendingReads > 0;
  const fileRef = useRef<HTMLInputElement>(null);
  /** The current list, also for reads that finish later. */
  const filesRef = useRef<Attachment[]>([]);
  const update = (next: Attachment[]) => {
    filesRef.current = next;
    setFiles(next);
  };

  const add = useAction({
    fn: () => api.post(`/api/projects/${projectId}/inputs`, { text: text.trim(), attachments: files.map(({ name, content, image }) => ({ name, content, encoding: image ? "base64" : "utf8" })) }),
    success: projectStatus === "paused" ? "Input saved - it is triaged after Resume" : "Input added - the crew triages it next",
    invalidate: [["project", projectId], ["overview"]],
    onSuccess: onClose,
  });

  const addFiles = async (list: File[], pasted = false) => {
    if (!list.length) return;
    setPendingReads((n) => n + 1);
    for (const f of list) {
      let name = sanitizeAttachmentName(f.name);
      const problem = inputAttachmentNameProblem(name);
      if (problem) {
        toast.error(`${f.name}: ${problem}`);
        continue;
      }
      const image = isImageAttachmentName(name);
      const maxBytes = image ? INPUT_IMAGE_MAX_BYTES : MAX_FILE_BYTES;
      const maxTotal = image ? INPUT_IMAGES_TOTAL_MAX_BYTES : MAX_TOTAL_BYTES;
      if (f.size > maxBytes) {
        toast.error(`${f.name} is larger than ${formatBytes(maxBytes)} and was skipped`);
        continue;
      }
      try {
        if (image && sniffImageType(new Uint8Array(await f.slice(0, 16).arrayBuffer())) !== imageTypeOfName(name)) {
          toast.error(`${f.name}: the content does not match the image type of its name`);
          continue;
        }
        const content = image ? await readFileAsBase64(f) : await readFileAsText(f);
        // Checked after reading, against the list as it is now.
        const now = filesRef.current;
        const same = now.filter((x) => x.image === image);
        if (image && same.length >= INPUT_IMAGES_MAX_COUNT) {
          toast.error(`${f.name}: at most ${INPUT_IMAGES_MAX_COUNT} images per input`);
          continue;
        }
        if (same.reduce((n, x) => n + x.size, 0) + f.size > maxTotal) {
          toast.error(`${f.name}: ${image ? "images" : "text files"} may total at most ${formatBytes(maxTotal)}`);
          continue;
        }
        // Every pasted screenshot is called "image.png"; a file picked twice is the same file.
        if (pasted) name = uniqueAttachmentName(name, now.map((x) => x.name));
        else if (now.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
          toast.error(`${name} is already attached`);
          continue;
        }
        update([...now, { name, original: pasted ? name : f.name, content, size: f.size, image }]);
      } catch (e) {
        toast.error(`Could not read ${f.name}: ${errorMessage(e)}`);
      }
    }
    setPendingReads((n) => n - 1);
  };

  const onPaste = (e: ClipboardEvent) => {
    const pasted = pastedFiles(e.clipboardData);
    if (!pasted.length) return;
    e.preventDefault();
    void addFiles(pasted, true);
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
        <div className="space-y-3" onPaste={onPaste}>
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
                {reading ? <Loader2 className="animate-spin" /> : <Paperclip />} Attach files
              </Button>
              <span className="text-[11px] text-subtle">
                Images (also pasted with {/Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘V" : "Ctrl+V"}) up to {formatBytes(INPUT_IMAGE_MAX_BYTES)} each, text and source files up to {formatBytes(MAX_FILE_BYTES)} each
              </span>
            </div>
            <input ref={fileRef} type="file" multiple hidden accept={[...INPUT_IMAGE_EXTENSIONS, ...INPUT_ATTACHMENT_EXTENSIONS].map((e) => `.${e}`).join(",")} onChange={(e) => (void addFiles(Array.from(e.target.files ?? [])), (e.target.value = ""))} />
            {files.length > 0 && (
              <ul className="mt-2 space-y-1">
                {files.map((f) => (
                  <li key={f.name} className="flex items-center gap-2 rounded border border-border px-2 py-1 text-[12px]">
                    {f.image ? (
                      <img src={`data:${imageTypeOfName(f.name)};base64,${f.content}`} alt="" className="size-10 shrink-0 rounded border border-border object-cover" />
                    ) : (
                      <FileText className="size-3.5 shrink-0 text-subtle" />
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono" title={f.original !== f.name ? `${f.original} is sent as ${f.name}` : f.name}>
                      {f.name}
                      {f.original !== f.name && <span className="ml-1.5 font-sans text-[11px] text-subtle">(from {f.original})</span>}
                    </span>
                    <span className="text-[11px] text-subtle">{formatBytes(f.size)}</span>
                    <Button variant="ghost" size="icon-sm" aria-label={`Remove ${f.name}`} onClick={() => update(filesRef.current.filter((x) => x.name !== f.name))}>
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

/** Thumbnail of an image sent with an input; opens it in full size. */
function InputImage({ input: i, name }: { input: ProjectInput; name: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let gone = false;
    let created: string | null = null;
    fetchImage(`/api/projects/${i.projectId}/inputs/${i.seq}/images/${encodeURIComponent(name)}`)
      .then((b) => {
        if (!gone) setUrl((created = URL.createObjectURL(b)));
      })
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [i.projectId, i.seq, name]);
  if (failed)
    return (
      <span className="flex size-12 items-center justify-center rounded border border-border text-subtle" title={`${name} could not be loaded`}>
        <ImageOff className="size-4" />
      </span>
    );
  return (
    <>
      <button type="button" disabled={!url} onClick={() => setOpen(true)} title={name} aria-label={`Open ${name}`} className="size-12 overflow-hidden rounded border border-border bg-black/40 cursor-zoom-in">
        {url && <img src={url} alt={name} className="h-full w-full object-cover" />}
      </button>
      {open && url && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent title={name} wide>
            <img src={url} alt={name} className="mx-auto max-h-[75dvh] max-w-full object-contain" />
          </DialogContent>
        </Dialog>
      )}
    </>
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
      {i.attachments.some((a) => isImageAttachmentName(a.name)) && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {i.attachments.filter((a) => isImageAttachmentName(a.name)).map((a) => <InputImage key={a.path} input={i} name={a.name} />)}
        </div>
      )}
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
