import type { ReactNode } from "react";
import { Tooltip as T } from "radix-ui";

export const TooltipProvider = T.Provider;

export function Tooltip({ content, children, side = "top" }: { content: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  if (!content) return <>{children}</>;
  return (
    <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content
          side={side}
          sideOffset={5}
          className="z-[100] max-w-xs rounded-md border border-border-strong bg-[#0f1726] px-2 py-1 text-xs text-foreground shadow-xl shadow-black/40"
        >
          {content}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}
