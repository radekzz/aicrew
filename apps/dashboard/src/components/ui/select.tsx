import { Select as S } from "radix-ui";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export function Select({ value, onValueChange, options, className, placeholder, ariaLabel }: { value: string; onValueChange: (v: string) => void; options: Array<{ value: string; label: string }>; className?: string; placeholder?: string; ariaLabel?: string }) {
  return (
    <S.Root value={value} onValueChange={onValueChange}>
      <S.Trigger
        aria-label={ariaLabel}
        className={cn(
          "inline-flex h-8 pointer-coarse:h-9 min-w-28 items-center justify-between gap-2 rounded-md border border-border-strong bg-[#0a101b] px-2.5 text-[13px] text-foreground focus:outline-none focus:ring-2 focus:ring-sky-500/20 cursor-pointer",
          className,
        )}
      >
        <S.Value placeholder={placeholder} />
        <S.Icon>
          <ChevronDown className="size-3.5 text-muted" />
        </S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content position="popper" sideOffset={4} className="z-[90] max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-border-strong bg-[#0f1726] shadow-xl shadow-black/50">
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                value={o.value}
                className="relative flex h-7 pointer-coarse:h-10 cursor-pointer select-none items-center rounded pl-7 pr-2 text-[13px] text-foreground outline-none data-[highlighted]:bg-surface-3"
              >
                <S.ItemIndicator className="absolute left-2">
                  <Check className="size-3.5 text-sky-400" />
                </S.ItemIndicator>
                <S.ItemText>{o.label}</S.ItemText>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
