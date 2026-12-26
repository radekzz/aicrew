import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("skeleton rounded-md", className)} />;
}

export function EmptyState({ icon, title, description, action, className, compact }: { icon?: ReactNode; title: ReactNode; description?: ReactNode; action?: ReactNode; className?: string; compact?: boolean }) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center", compact ? "gap-1.5 py-6" : "gap-2.5 py-14", className)}>
      {icon && <div className={cn("flex items-center justify-center rounded-xl border border-border bg-surface-2 text-muted", compact ? "size-8 [&_svg]:size-4" : "size-11 [&_svg]:size-5")}>{icon}</div>}
      <div className={cn("font-medium text-[#c9d4e5]", compact ? "text-xs" : "text-sm")}>{title}</div>
      {description && <div className={cn("max-w-md text-muted", compact ? "text-[11px]" : "text-xs leading-relaxed")}>{description}</div>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <EmptyState
      icon={<AlertTriangle className="text-red-400" />}
      title="Could not load data"
      description={error instanceof Error ? error.message : String(error)}
      action={
        onRetry && (
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RefreshCw /> Retry
          </Button>
        )
      }
    />
  );
}

export function Kpi({ label, value, sub, icon, tone }: { label: ReactNode; value: ReactNode; sub?: ReactNode; icon?: ReactNode; tone?: string }) {
  return (
    <div className="relative overflow-hidden rounded-lg border border-border bg-surface/90 px-3 py-3 sm:px-4">
      <div className="flex items-start justify-between gap-2 text-[11px] font-medium uppercase tracking-wider text-muted">
        {label}
        {icon && <span className={cn("[&_svg]:size-4", tone ?? "text-subtle")}>{icon}</span>}
      </div>
      <div className="mt-1.5 text-2xl font-semibold tabular-nums tracking-tight">{value}</div>
      {sub && <div className="mt-0.5 text-[11px] text-muted sm:truncate">{sub}</div>}
    </div>
  );
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">{children}</h2>
      {right}
    </div>
  );
}

/** Horizontal meter with label, used for resources and stats. */
export function Meter({ label, value, max, display, tone = "bg-sky-400", warnAt = 0.8 }: { label: ReactNode; value: number | null | undefined; max: number; display?: ReactNode; tone?: string; warnAt?: number }) {
  const ratio = value === null || value === undefined || max <= 0 ? null : Math.max(0, Math.min(1, value / max));
  const color = ratio === null ? "bg-slate-600" : ratio >= 0.95 ? "bg-red-400" : ratio >= warnAt ? "bg-amber-400" : tone;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-[11px]">
        <span className="text-muted">{label}</span>
        <span className="font-mono tabular-nums text-[#c9d4e5]">{display ?? (ratio === null ? "n/a" : `${Math.round(ratio * 100)}%`)}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
        {ratio !== null && <div className={cn("h-full rounded-full transition-[width] duration-500", color)} style={{ width: `${Math.max(2, ratio * 100)}%` }} />}
      </div>
    </div>
  );
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-mono text-[11.5px]", className)}>{children}</span>;
}

export function JsonBlock({ value, className }: { value: unknown; className?: string }) {
  return (
    <pre className={cn("max-h-80 overflow-auto rounded-md border border-border bg-[#0a101b] p-3 font-mono text-[11px] leading-relaxed text-[#b5c2d6]", className)}>
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}
