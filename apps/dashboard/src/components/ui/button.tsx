import { forwardRef, type ButtonHTMLAttributes } from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors select-none disabled:pointer-events-none disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0 cursor-pointer",
  {
    variants: {
      variant: {
        default: "bg-sky-500 text-slate-950 hover:bg-sky-400 shadow-[0_0_0_1px_rgb(56_189_248/0.4),0_4px_14px_-4px_rgb(56_189_248/0.5)]",
        secondary: "bg-surface-3 text-foreground border border-border-strong hover:bg-[#1d2a40]",
        outline: "border border-border-strong bg-transparent text-foreground hover:bg-surface-2",
        ghost: "text-muted hover:text-foreground hover:bg-surface-2",
        destructive: "bg-red-500/90 text-white hover:bg-red-500",
        "destructive-outline": "border border-red-500/40 text-red-300 hover:bg-red-500/10",
        success: "bg-emerald-500/90 text-slate-950 hover:bg-emerald-400",
        link: "text-sky-400 underline-offset-2 hover:underline px-0",
      },
      size: {
        default: "h-8 px-3 text-[13px] pointer-coarse:h-10",
        sm: "h-7 px-2.5 text-xs pointer-coarse:h-9",
        xs: "h-6 px-2 text-[11px] rounded pointer-coarse:h-8",
        lg: "h-10 px-5 text-sm",
        icon: "size-8 pointer-coarse:size-10",
        "icon-sm": "size-7 pointer-coarse:size-9",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(({ className, variant, size, asChild, type, ...props }, ref) => {
  const Comp = asChild ? Slot.Root : "button";
  return <Comp ref={ref} type={asChild ? undefined : (type ?? "button")} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
});
Button.displayName = "Button";
