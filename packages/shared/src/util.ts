import { createHash, randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const now = (): number => Date.now();

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return resolve(p);
}

/** Absolute folder from user input: only `~`, `~/...` or an absolute path (not `~user/...`, not relative). */
export function resolveFolderInput(raw: string): string {
  const v = raw.trim();
  if (!(v === "~" || v.startsWith("~/") || isAbsolute(v))) throw Object.assign(new Error("folder must be an absolute path (or start with ~/)"), { statusCode: 400 });
  return expandHome(v);
}

/** a === b or a lies inside b. */
export function isInsidePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return ra === rb || ra.startsWith(rb.endsWith(sep) ? rb : rb + sep);
}

/**
 * Canonical path as the OS sees it: native realpath (real letter case on macOS/Windows) for the deepest
 * existing ancestor, with the not-yet-existing rest appended as written.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  let head = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return abs;
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** macOS (APFS default) and Windows match paths case-insensitively - so must our checks. */
export const PATHS_CASE_INSENSITIVE = platform() === "darwin" || platform() === "win32";

/** Comparison key of a path: Unicode-normalised, and lower-cased where the file system ignores case. */
export const foldPathCase = (p: string): string => (PATHS_CASE_INSENSITIVE ? p.normalize("NFD").toLowerCase() : p.normalize("NFD"));

/** Canonical and case-folded: two spellings of the same folder (existing or not) get the same key. */
const pathKey = (p: string): string => foldPathCase(canonicalPath(p));

/** a and b are the same folder or one lies inside the other (compared as written and canonicalised: symlinks, letter case). */
export function pathsOverlap(a: string, b: string): boolean {
  if (isInsidePath(a, b) || isInsidePath(b, a)) return true;
  const ka = pathKey(a);
  const kb = pathKey(b);
  return isInsidePath(ka, kb) || isInsidePath(kb, ka);
}

/** a is b or lies inside b (compared as written and canonicalised: symlinks, letter case). */
export function isInsidePathReal(a: string, b: string): boolean {
  return isInsidePath(a, b) || isInsidePath(pathKey(a), pathKey(b));
}

/** Files that do not make a folder "used" (Finder/Explorer metadata). */
export const IGNORABLE_DIR_ENTRIES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export function slugify(text: string, max = 40): string {
  const s = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "project";
}

// ---------------------------------------------------------------------------
// Failure fingerprinting
// ---------------------------------------------------------------------------

/**
 * Normalises volatile parts of an error output (paths, numbers, hashes,
 * timestamps, durations) so that the same underlying failure produces the
 * same fingerprint across attempts.
 */
export function normalizeFailureText(text: string): string {
  return text
    .split("\n")
    .filter((l) => /error|fail|exception|cannot|unable|not found|denied|expected|assert|panic|fatal/i.test(l))
    .slice(0, 40)
    .join("\n")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, "<ts>")
    .replace(/(?:\/[\w.@-]+)+/g, "<path>")
    .replace(/[A-Za-z]:\\[\\\w.@ -]+/g, "<path>")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<hash>")
    .replace(/\d+(\.\d+)?\s?(ms|s|sec|seconds|m)\b/g, "<dur>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function failureFingerprint(failureClass: string, text: string): string {
  const normalized = normalizeFailureText(text) || text.slice(0, 500).toLowerCase();
  return `${failureClass}:${sha1(normalized).slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Context budgeting
// ---------------------------------------------------------------------------

/** Rough token estimate (chars / 4), good enough for budgeting. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

/** Keeps the head and tail of a text, marking the elided middle. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars < 200) return text.slice(0, maxChars);
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head - 60;
  return `${text.slice(0, head)}\n\n[... ${text.length - head - tail} characters omitted ...]\n\n${text.slice(-tail)}`;
}

export interface ContextSection {
  title: string;
  content: string;
  /** Lower number = more important; dropped/truncated last. */
  priority: number;
  /** Minimum characters kept when the section is truncated. */
  minChars?: number;
}

/**
 * Packs sections into a character budget. Sections are truncated starting
 * with the least important ones; mandatory sections (priority 0) are never
 * dropped, only truncated down to their minChars.
 */
export function packContext(sections: ContextSection[], budgetChars: number): string {
  const live = sections.filter((s) => s.content.trim().length > 0).map((s) => ({ ...s }));
  const total = () => live.reduce((n, s) => n + s.content.length + s.title.length + 8, 0);
  const order = [...live].sort((a, b) => b.priority - a.priority);
  for (const s of order) {
    const over = total() - budgetChars;
    if (over <= 0) break;
    const min = s.minChars ?? (s.priority === 0 ? 2000 : 0);
    const target = Math.max(min, s.content.length - over);
    if (target <= 0) s.content = "";
    else s.content = truncateMiddle(s.content, target);
  }
  // Output keeps the caller's order; priority only decides what is truncated first.
  return live
    .filter((s) => s.content.length > 0)
    .map((s) => `## ${s.title}\n\n${s.content.trim()}`)
    .join("\n\n");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function backoffMs(attempt: number, baseSeconds = 20, multiplier = 2, capSeconds = 900): number {
  const s = Math.min(capSeconds, baseSeconds * Math.pow(multiplier, Math.max(0, attempt - 1)));
  // +-20 % jitter keeps parallel retries from synchronising
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(s * 1000 * jitter);
}

export function safeJsonParse<T = unknown>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Extracts the last top-level JSON object found in a text (for providers without native structured output). */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = [...fenced.reverse(), text];
  for (const c of candidates) {
    const start = c.indexOf("{");
    const end = c.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const v = JSON.parse(c.slice(start, end + 1));
        if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
      } catch {
        /* try next */
      }
    }
  }
  return null;
}

/**
 * Claude Code's own error when `--resume <id>` names a session it cannot find. Only this exact CLI
 * phrase is recognised (Codex/OpenCode wording is not documented, so they are not matched).
 */
export const CLAUDE_RESUME_NOT_FOUND = "No conversation found with session ID";

/**
 * Marker in a gate summary for failures caused by the worker environment that a later run on the
 * same worker can succeed (not the code's fault): the engine retries them a few times, never
 * charging an attempt, instead of blocking the task or sending an agent to "fix" them.
 */
export const TRANSIENT_ENVIRONMENT_FAILURE = "transient environment failure";
