import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

export function Card({ className, ...p }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("rounded-lg border border-border bg-surface/90 shadow-[0_1px_0_0_rgb(255_255_255/0.02)_inset]", className)} {...p} />;
}

export function CardHeader({ className, title, description, actions, icon, children }: { className?: string; title?: ReactNode; description?: ReactNode; actions?: ReactNode; icon?: ReactNode; children?: ReactNode }) {
  return (
    <div className={cn("flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2.5 sm:flex-nowrap", className)}>
      <div className="min-w-0 flex-1 basis-40 sm:flex-initial sm:basis-auto">
        {title && (
          <h3 className="flex items-center gap-2 text-[13px] font-semibold tracking-tight text-foreground">
            {icon && <span className="text-muted [&_svg]:size-3.5">{icon}</span>}
            {title}
          </h3>
        )}
        {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
        {children}
      </div>
      {actions && <div className="flex max-w-full items-center gap-1.5 sm:shrink-0">{actions}</div>}
    </div>
  );
}

export function CardContent({ className, ...p }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("p-4", className)} {...p} />;
}
