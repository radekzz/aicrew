import type { Task } from "@aicrew/persistence";

/**
 * A RETRYING task due within this window keeps a slot on a worker that can run it when it outranks
 * the work eligible now (see `lease()`). Longer backoffs (provider cooldowns, later retries) hold nothing.
 * The hold of one retry therefore never lasts longer than this window.
 */
export const RETRY_HOLD_WINDOW_MS = 60_000;

/**
 * Cap of the backoff before a retry on the generic failure path (implementation bug, failed studio
 * validation, invalid output, timeout, test defect, conflict). Provider outages, rate limits, credentials
 * and environment failures have their own waits; `dependency_failure` and `unknown` keep the long backoff
 * (up to 10 minutes), because an external outage can last minutes. The cap
 * keeps every such backoff (cap +20 % jitter = 54 s) inside RETRY_HOLD_WINDOW_MS, so a retry that outranks
 * the waiting work always keeps its slot: with a longer backoff (71 s observed on a third attempt) the freed
 * slot went to lower-priority work and the user-requested retry waited a whole task (tens of minutes).
 */
export const RETRY_BACKOFF_CAP_SECONDS = 45;

const DONE = new Set(["COMPLETED", "CANCELLED"]);

/**
 * Critical-path weight of every task of one project: the number of unfinished tasks that transitively
 * depend on it (`dependencies` hold task keys). Follow-up work of a task (review, repair, conflict,
 * integrate: `input.targetTaskId`) inherits its target's weight, because the target's dependants wait
 * for it. Linear in tasks plus edges per task (a project has ~100 tasks); computed once per lease call.
 */
export function criticalPathWeights(projectTasks: Task[]): Map<string, number> {
  const open = projectTasks.filter((t) => !DONE.has(t.status));
  const dependants = new Map<string, string[]>(); // key -> keys of unfinished tasks depending on it directly
  for (const t of open) {
    for (const d of t.dependencies) {
      const ls = dependants.get(d);
      if (ls) ls.push(t.key);
      else dependants.set(d, [t.key]);
    }
  }
  const byKey = new Map<string, number>();
  const count = (key: string): number => {
    const cached = byKey.get(key);
    if (cached !== undefined) return cached;
    const seen = new Set<string>();
    const stack = [...(dependants.get(key) ?? [])];
    while (stack.length) {
      const k = stack.pop()!;
      if (seen.has(k) || k === key) continue;
      seen.add(k);
      for (const n of dependants.get(k) ?? []) if (!seen.has(n)) stack.push(n);
    }
    byKey.set(key, seen.size);
    return seen.size;
  };
  const byId = new Map(projectTasks.map((t) => [t.id, t]));
  const out = new Map<string, number>();
  for (const t of projectTasks) {
    const target = typeof t.input.targetTaskId === "string" ? byId.get(t.input.targetTaskId) : undefined;
    out.set(t.id, Math.max(count(t.key), target && target.id !== t.id ? count(target.key) : 0));
  }
  return out;
}

/** A task that already ran (a retry) goes before fresh work of the same rank: it holds a started chain. */
export function isRetry(t: Task): boolean {
  return t.status === "RETRYING" || t.attempts > 0;
}

/**
 * Lease order within one slot class (light tasks are tried before heavy ones separately): explicit
 * priority first (system follow-ups such as review/integrate/conflict carry their target's priority plus
 * an offset, so they keep their precedence), then the critical-path weight, then retries before fresh
 * tasks, then age (full ties keep the store's order: the sort is stable). Negative when `a` goes first.
 */
export function compareLeaseRank(a: Task, b: Task, weight: (t: Task) => number): number {
  return (
    b.priority - a.priority ||
    weight(b) - weight(a) ||
    Number(isRetry(b)) - Number(isRetry(a)) ||
    a.createdAt - b.createdAt
  );
}
