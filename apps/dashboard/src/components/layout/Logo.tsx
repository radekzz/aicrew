import { useId } from "react";
import { cn } from "@/lib/utils";

export function Logo({ className }: { className?: string }) {
  // Unique per instance: a gradient inside a hidden copy of the logo does not render.
  const gradient = useId();
  return (
    <svg viewBox="0 0 32 32" className={cn("size-7", className)} aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#38bdf8" />
          <stop offset="1" stopColor="#a78bfa" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="#0d1626" stroke="#22324d" />
      <path d="M9 22l7-13 7 13" stroke={`url(#${gradient})`} strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="16" cy="18" r="2" fill="#38bdf8" />
    </svg>
  );
}
