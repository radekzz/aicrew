import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ImageOff, X } from "lucide-react";
import { Dialog as D } from "radix-ui";
import type { Artifact } from "@/lib/types";
import { artifactUrl } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";

export function ScreenshotGallery({ artifacts, emptyText = "No screenshots captured yet" }: { artifacts: Artifact[]; emptyText?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const shots = artifacts.filter((a) => a.kind === "screenshot");
  if (!shots.length)
    return (
      <div className="flex flex-col items-center gap-1.5 py-8 text-center">
        <ImageOff className="size-5 text-subtle" />
        <div className="text-xs text-muted">{emptyText}</div>
      </div>
    );
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        {shots.map((a, i) => (
          <figure key={a.id} className="overflow-hidden rounded-md border border-border bg-[#0a101b]">
            {a.storedPath ? (
              <button type="button" onClick={() => setOpen(i)} className="block aspect-video w-full overflow-hidden bg-black/40 cursor-zoom-in" aria-label={`Open ${a.name}`}>
                <img src={artifactUrl(a.id)} alt={a.name} loading="lazy" className="h-full w-full object-contain transition-transform hover:scale-[1.02]" />
              </button>
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-1 p-3 text-center text-[11px] text-muted">
                <ImageOff className="size-4 text-subtle" />
                Stored on worker <span className="font-mono">{a.workerId ?? "?"}</span>
                <span className="break-all font-mono text-[10px] text-subtle">{a.workerPath}</span>
              </div>
            )}
            <figcaption className="border-t border-border px-2.5 py-1.5">
              <div className="truncate text-[12px]">{a.name}</div>
              <div className="text-[10.5px] text-subtle">{formatDateTime(a.createdAt)}{typeof a.meta?.viewport === "string" ? ` · ${a.meta.viewport}` : ""}</div>
            </figcaption>
          </figure>
        ))}
      </div>
      <Lightbox shots={shots} index={open} onIndex={setOpen} />
    </>
  );
}

function Lightbox({ shots, index, onIndex }: { shots: Artifact[]; index: number | null; onIndex: (i: number | null) => void }) {
  const stored = shots.filter((s) => s.storedPath);
  const cur = index !== null ? shots[index] : null;
  const pos = cur ? stored.indexOf(cur) : -1;
  const go = (d: number) => {
    if (pos < 0 || !stored.length) return;
    const next = stored[(pos + d + stored.length) % stored.length];
    onIndex(shots.indexOf(next));
  };
  useEffect(() => {
    if (index === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") go(1);
      if (e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  return (
    <D.Root open={cur !== null} onOpenChange={(o) => !o && onIndex(null)}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/90" />
        <D.Content className="fixed inset-0 z-50 flex flex-col items-center justify-center p-10 focus:outline-none">
          <D.Title className="sr-only">{cur?.name ?? "Screenshot"}</D.Title>
          <D.Description className="sr-only">Screenshot preview</D.Description>
          {cur && <img src={artifactUrl(cur.id)} alt={cur.name} className="max-h-full max-w-full rounded-md border border-border-strong object-contain shadow-2xl" />}
          <div className="mt-3 text-[13px] text-muted">{cur?.name} · {pos + 1}/{stored.length}</div>
          <D.Close className="absolute right-4 top-4 rounded-md bg-surface-3/80 p-2 text-foreground hover:bg-surface-3 cursor-pointer" aria-label="Close">
            <X className="size-5" />
          </D.Close>
          {stored.length > 1 && (
            <>
              <button type="button" onClick={() => go(-1)} aria-label="Previous screenshot" className="absolute left-4 top-1/2 -translate-y-1/2 rounded-full bg-surface-3/80 p-2 hover:bg-surface-3 cursor-pointer">
                <ChevronLeft className="size-5" />
              </button>
              <button type="button" onClick={() => go(1)} aria-label="Next screenshot" className="absolute right-4 top-1/2 -translate-y-1/2 rounded-full bg-surface-3/80 p-2 hover:bg-surface-3 cursor-pointer">
                <ChevronRight className="size-5" />
              </button>
            </>
          )}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
