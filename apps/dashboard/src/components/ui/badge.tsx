import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import { TONE_CLASSES, toneOf, statusLabel, type Tone } from "@/lib/status";

export function Badge({ tone = "slate", className, ...p }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return (
    <span
      className={cn("inline-flex h-5 items-center gap-1 whitespace-nowrap rounded border px-1.5 text-[11px] font-medium leading-none", TONE_CLASSES[tone].badge, className)}
      {...p}
    />
  );
}

/** Status pill with a coloured dot; animates for in-flight states. */
export function StatusBadge({ status, className, label }: { status: string; className?: string; label?: string }) {
  const tone = toneOf(status);
  const live = ["RUNNING", "running", "QUEUED", "RETRYING", "TESTING", "REVIEW_REQUIRED"].includes(status);
  return (
    <Badge tone={tone} className={cn("capitalize", className)}>
      <span className={cn("size-1.5 rounded-full", TONE_CLASSES[tone].dot, live && "animate-pulse-soft")} />
      {label ?? statusLabel(status)}
    </Badge>
  );
}

export function Dot({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return <span className={cn("inline-block size-2 rounded-full", TONE_CLASSES[tone].dot, pulse && "animate-pulse-soft", className)} />;
}

export function Chip({ className, ...p }: HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn("inline-flex h-5 items-center rounded border border-border-strong bg-surface-2 px-1.5 font-mono text-[10.5px] text-[#b5c2d6]", className)} {...p} />;
}
