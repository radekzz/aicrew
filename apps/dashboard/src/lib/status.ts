/** One consistent colour language for every status across the dashboard. */
export type Tone = "blue" | "green" | "red" | "violet" | "amber" | "slate" | "cyan";

export const TONE_HEX: Record<Tone, string> = {
  blue: "#3b9eff",
  green: "#34d399",
  red: "#f87171",
  violet: "#a78bfa",
  amber: "#fbbf24",
  slate: "#64748b",
  cyan: "#22d3ee",
};

export const TONE_CLASSES: Record<Tone, { badge: string; dot: string; text: string; bar: string; ring: string }> = {
  blue: { badge: "bg-sky-500/12 text-sky-300 border-sky-500/30", dot: "bg-sky-400", text: "text-sky-300", bar: "bg-sky-400", ring: "ring-sky-500/40" },
  green: { badge: "bg-emerald-500/12 text-emerald-300 border-emerald-500/30", dot: "bg-emerald-400", text: "text-emerald-300", bar: "bg-emerald-400", ring: "ring-emerald-500/40" },
  red: { badge: "bg-red-500/12 text-red-300 border-red-500/30", dot: "bg-red-400", text: "text-red-300", bar: "bg-red-400", ring: "ring-red-500/40" },
  violet: { badge: "bg-violet-500/12 text-violet-300 border-violet-500/30", dot: "bg-violet-400", text: "text-violet-300", bar: "bg-violet-400", ring: "ring-violet-500/40" },
  amber: { badge: "bg-amber-500/12 text-amber-300 border-amber-500/30", dot: "bg-amber-400", text: "text-amber-300", bar: "bg-amber-400", ring: "ring-amber-500/40" },
  slate: { badge: "bg-slate-500/12 text-slate-300 border-slate-500/30", dot: "bg-slate-400", text: "text-slate-400", bar: "bg-slate-500", ring: "ring-slate-500/40" },
  cyan: { badge: "bg-cyan-500/12 text-cyan-300 border-cyan-500/30", dot: "bg-cyan-400", text: "text-cyan-300", bar: "bg-cyan-400", ring: "ring-cyan-500/40" },
};

const MAP: Record<string, Tone> = {
  // task statuses
  PENDING: "slate",
  READY: "cyan",
  QUEUED: "blue",
  RUNNING: "blue",
  REVIEW_REQUIRED: "violet",
  TESTING: "violet",
  FAILED: "red",
  RETRYING: "amber",
  BLOCKED: "red",
  COMPLETED: "green",
  CANCELLED: "slate",
  // project statuses
  draft: "slate",
  running: "blue",
  paused: "amber",
  completed: "green",
  blocked: "red",
  cancelled: "slate",
  // executions
  succeeded: "green",
  failed: "red",
  lost: "amber",
  // gates
  passed: "green",
  not_applicable: "slate",
  not_executed: "slate",
  // workers
  online: "green",
  offline: "slate",
  draining: "amber",
  // criteria / findings
  verified: "green",
  unverified: "amber",
  open: "red",
  resolved: "green",
  superseded: "slate",
  // user inputs
  pending: "slate",
  triaging: "blue",
  applied: "green",
  needs_decision: "violet",
  // lessons
  proposed: "amber",
  accepted: "green",
  rejected: "slate",
  // event levels
  info: "slate",
  warn: "amber",
  error: "red",
  decision: "violet",
  success: "green",
  // severity
  critical: "red",
  major: "amber",
  minor: "blue",
};

export function toneOf(status: string | null | undefined): Tone {
  if (!status) return "slate";
  return MAP[status] ?? MAP[status.toLowerCase()] ?? "slate";
}

export function statusLabel(s: string): string {
  return s.replace(/_/g, " ").toLowerCase();
}

export const PHASE_LABEL: Record<string, string> = {
  REQUIREMENTS: "Requirements",
  ARCHITECTURE: "Architecture",
  PLANNING: "Planning",
  IMPLEMENTATION: "Implementation",
  QUALITY: "Quality",
  REPAIR: "Repair",
  ACCEPTANCE: "Acceptance",
  DELIVERY: "Delivery",
  DONE: "Done",
};
