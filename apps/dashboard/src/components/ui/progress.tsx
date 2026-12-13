import { Progress as P } from "radix-ui";
import { cn } from "@/lib/utils";

export function Progress({ value, className, barClassName, label }: { value: number; className?: string; barClassName?: string; label?: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <P.Root value={v} aria-label={label} className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)}>
      <P.Indicator className={cn("h-full rounded-full bg-sky-400 transition-[width] duration-500", barClassName)} style={{ width: `${v}%` }} />
    </P.Root>
  );
}
