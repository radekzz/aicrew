import type { ReactNode } from "react";
import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

export function DialogContent({ className, children, title, description, wide, footer }: { className?: string; children: ReactNode; title: ReactNode; description?: ReactNode; wide?: boolean; footer?: ReactNode }) {
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[2px]" />
      <D.Content
        className={cn(
          "fixed left-1/2 top-1/2 z-50 flex max-h-[90dvh] w-[calc(100vw-1rem)] sm:w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-border-strong bg-surface shadow-2xl shadow-black/60 focus:outline-none",
          wide ? "max-w-4xl" : "max-w-lg",
          className,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-4 py-3.5 sm:px-5">
          <div>
            <D.Title className="text-[15px] font-semibold tracking-tight">{title}</D.Title>
            {description ? <D.Description className="mt-0.5 text-xs text-muted">{description}</D.Description> : <D.Description className="sr-only">{String(title)}</D.Description>}
          </div>
          <D.Close className="shrink-0 rounded p-1 pointer-coarse:p-2.5 pointer-coarse:-mr-2 pointer-coarse:-mt-1.5 text-muted hover:bg-surface-3 hover:text-foreground cursor-pointer" aria-label="Close">
            <X className="size-4" />
          </D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">{footer}</div>}
      </D.Content>
    </D.Portal>
  );
}

/** Right-side drawer built on the dialog primitive. */
export function Sheet({ open, onOpenChange, title, description, children, actions }: { open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <D.Content className="fixed inset-y-0 right-0 z-50 flex w-[min(640px,100vw)] flex-col border-l border-border-strong bg-surface shadow-2xl shadow-black/60 focus:outline-none">
          <div className="flex items-start justify-between gap-4 border-b border-border px-4 py-3.5 sm:px-5">
            <div className="min-w-0">
              <D.Title className="text-[15px] max-sm:line-clamp-2 sm:truncate font-semibold tracking-tight">{title}</D.Title>
              {description ? <D.Description asChild><div className="mt-1 text-xs text-muted">{description}</div></D.Description> : <D.Description className="sr-only">details</D.Description>}
            </div>
            <div className="flex items-center gap-1.5">
              {actions}
              <D.Close className="shrink-0 rounded p-1 pointer-coarse:p-2.5 pointer-coarse:-mr-2 pointer-coarse:-mt-1.5 text-muted hover:bg-surface-3 hover:text-foreground cursor-pointer" aria-label="Close">
                <X className="size-4" />
              </D.Close>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
