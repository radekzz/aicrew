import { Switch as S } from "radix-ui";
import { cn } from "@/lib/utils";

export function Switch({ checked, onCheckedChange, id, ariaLabel, className }: { checked: boolean; onCheckedChange: (v: boolean) => void; id?: string; ariaLabel?: string; className?: string }) {
  return (
    <S.Root
      id={id}
      aria-label={ariaLabel}
      checked={checked}
      onCheckedChange={onCheckedChange}
      className={cn(
        "relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-surface-3 transition-colors data-[state=checked]:border-sky-500/60 data-[state=checked]:bg-sky-500/80",
        className,
      )}
    >
      <S.Thumb className="block size-3.5 translate-x-[1px] rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-[15px]" />
    </S.Root>
  );
}
