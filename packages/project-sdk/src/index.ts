import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ArtifactRef, CommandOutcome, GateId, GateStatus } from "@aicrew/shared";
import { runCommand, startProcess, type SandboxPolicy } from "@aicrew/security";

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

export interface ProjectCommands {
  install?: string | null;
  build?: string | null;
  test?: string | null;
  lint?: string | null;
  typecheck?: string | null;
  e2e?: string | null;
  preview?: string | null;
  previewUrl?: string | null;
}

export interface ProjectCapabilities {
  adapter: string;
  languages: string[];
  frameworks: string[];
  packageManager?: string;
  commands: ProjectCommands;
  /** Worker capabilities required to build/test this project (e.g. "unity", "dotnet"). */
  requiredWorkerCapabilities: string[];
  /** What kind of graphical surface the project has (drives visual verification). */
  gui: "web" | "mobile" | "game" | "desktop" | "none";
  hasTests: boolean;
  notes: string[];
  /** Missing tooling etc. Gates that need it report "blocked". */
  blockers: string[];
}

export interface CommandResult {
  status: GateStatus;
  summary: string;
  outcome?: CommandOutcome;
}

export interface TestReport extends CommandResult {
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
}

export interface ValidationReport extends CommandResult {
  issues?: number;
}

export interface PreviewResult {
  status: GateStatus;
  url: string | null;
  summary: string;
  stop: () => Promise<void>;
  logs: () => string;
}

export type ProjectArtifact = ArtifactRef;

export interface AdapterContext {
  workspace: string;
  sandbox: SandboxPolicy;
  /** Command overrides (architect/user supplied) take precedence over detection. */
  overrides?: ProjectCommands;
  timeoutMs?: number;
  onOutput?: (stream: "stdout" | "stderr" | "system", text: string) => void;
  audit?: (entry: { command: string; cwd: string; sandboxed: boolean; exitCode: number | null; durationMs: number; blocked?: string }) => void;
  signal?: AbortSignal;
  /** Directory for artifacts (screenshots, reports) produced by this run. */
  artifactsDir: string;
  /** Capabilities of the worker running the adapter. */
  workerCapabilities: string[];
  /** When false, dependency installs must skip lifecycle scripts (npm --ignore-scripts etc.). */
  allowInstallScripts?: boolean;
}

/**
 * Technology-agnostic project adapter (spec section 11). Methods receive the
 * execution context explicitly so one adapter instance can serve many
 * workspaces concurrently.
 */
export interface ProjectAdapter {
  id: string;
  name: string;
  /** Higher priority adapters win when several detect a workspace. */
  priority: number;
  detect(workspace: string): Promise<boolean>;
  discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities>;
  installDependencies(ctx: AdapterContext): Promise<CommandResult>;
  build(ctx: AdapterContext): Promise<CommandResult>;
  test(ctx: AdapterContext): Promise<TestReport>;
  lint(ctx: AdapterContext): Promise<ValidationReport>;
  launchPreview(ctx: AdapterContext): Promise<PreviewResult>;
  collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]>;
  /** Technology specific quality gates (defaults to DEFAULT_GATES). */
  qualityGates?(caps: ProjectCapabilities): GateId[];
  /** Optional extra gates (e.g. Unity play-mode tests, e2e). */
  e2e?(ctx: AdapterContext): Promise<TestReport>;
  typecheck?(ctx: AdapterContext): Promise<ValidationReport>;
}

export const DEFAULT_GATES: GateId[] = [
  "requirements",
  "compilation",
  "build",
  "lint",
  "unit_tests",
  "integration_tests",
  "e2e_tests",
  "code_review",
  "security",
  "documentation",
  "regression",
  "visual",
  "performance",
];

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export class AdapterRegistry {
  private adapters = new Map<string, ProjectAdapter>();
  register(a: ProjectAdapter): void {
    this.adapters.set(a.id, a);
  }
  get(id: string): ProjectAdapter | undefined {
    return this.adapters.get(id);
  }
  list(): ProjectAdapter[] {
    return [...this.adapters.values()].sort((a, b) => b.priority - a.priority);
  }
  /** Picks the explicitly requested adapter, else the highest-priority detecting one, else "generic". */
  async resolve(workspace: string, preferred?: string | null): Promise<ProjectAdapter> {
    if (preferred && this.adapters.has(preferred)) return this.adapters.get(preferred)!;
    for (const a of this.list()) {
      if (a.id === "generic") continue;
      try {
        if (await a.detect(workspace)) return a;
      } catch {
        /* ignore detection errors */
      }
    }
    return this.adapters.get("generic")!;
  }
}

// ---------------------------------------------------------------------------
// Helpers for command based adapters
// ---------------------------------------------------------------------------

export function readJson<T = Record<string, unknown>>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

export function fileExists(...parts: string[]): boolean {
  return existsSync(join(...parts));
}

/** Dependency, cache and build-output directories that project scans skip (exact names). */
export const IGNORED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "build", "Library", "Temp", "obj", "bin", ".venv", "venv", "__pycache__", "Intermediate", "Saved", "DerivedDataCache", ".expo", "ios", "android"]);

/** Finds files by predicate (bounded depth, skips heavy directories). */
export function findFiles(root: string, pred: (rel: string) => boolean, maxDepth = 4, limit = 200): string[] {
  const out: string[] = [];
  const skip = IGNORED_DIRS;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= limit) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      if (skip.has(e)) continue;
      const p = join(dir, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      const rel = relative(root, p);
      if (st.isDirectory()) walk(p, depth + 1);
      else if (pred(rel)) out.push(rel);
      if (out.length >= limit) return;
    }
  };
  walk(root, 0);
  return out;
}

export async function runStep(ctx: AdapterContext, command: string | null | undefined, label: string, timeoutMs?: number): Promise<CommandResult> {
  if (!command) return { status: "not_applicable", summary: `no ${label} command defined` };
  ctx.onOutput?.("system", `$ ${command}`);
  const outcome = await runCommand({
    command,
    cwd: ctx.workspace,
    sandbox: ctx.sandbox,
    timeoutMs: timeoutMs ?? ctx.timeoutMs ?? 20 * 60_000,
    onOutput: (s, t) => ctx.onOutput?.(s, t),
    audit: ctx.audit,
    signal: ctx.signal,
  });
  const ok = outcome.exitCode === 0;
  if (outcome.output.startsWith("Blocked by studio security policy")) {
    return { status: "blocked", summary: outcome.output, outcome };
  }
  if (outcome.exitCode === 127 || /command not found|is not recognized as an internal/i.test(outcome.output.slice(-2000))) {
    return { status: "blocked", summary: `${label}: required tool not available (${command})`, outcome };
  }
  return {
    status: ok ? "passed" : "failed",
    summary: ok ? `${label} succeeded in ${Math.round(outcome.durationMs / 1000)}s` : `${label} failed (exit ${outcome.exitCode}${outcome.timedOut ? ", timed out" : ""})`,
    outcome,
  };
}

/** Best-effort test summary parsing for common runners (vitest, jest, mocha, pytest, dotnet, go, cargo, Unity XML). */
export function parseTestCounts(output: string): { total?: number; passed?: number; failed?: number; skipped?: number } {
  const o = output.replace(/\x1b\[[0-9;]*m/g, "");
  let m = o.match(/^[#ℹ] tests (\d+)[\s\S]*?^[#ℹ] pass (\d+)[\s\S]*?^[#ℹ] fail (\d+)/m); // node:test (tap/spec reporter)
  if (m) {
    const skipped = Number(o.match(/^[#ℹ] skipped (\d+)/m)?.[1] ?? 0);
    return { total: Number(m[1]), passed: Number(m[2]), failed: Number(m[3]), skipped };
  }
  m = o.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed(?:\s*\|\s*(\d+)\s+skipped)?\s*\((\d+)\)/); // vitest
  if (m) return { failed: Number(m[1] ?? 0), passed: Number(m[2]), skipped: Number(m[3] ?? 0), total: Number(m[4]) };
  m = o.match(/Tests:\s+(?:(\d+)\s+failed,\s+)?(?:(\d+)\s+skipped,\s+)?(?:(\d+)\s+passed,\s+)?(\d+)\s+total/); // jest
  if (m) return { failed: Number(m[1] ?? 0), skipped: Number(m[2] ?? 0), passed: Number(m[3] ?? 0), total: Number(m[4]) };
  m = o.match(/(\d+)\s+failed(?:,\s+(\d+)\s+passed)?.*\bin\s+[\d.]+s/); // pytest failures first
  if (m) {
    const failed = Number(m[1]);
    const passed = Number(m[2] ?? 0);
    return { failed, passed, total: failed + passed };
  }
  m = o.match(/(\d+)\s+passed(?:,\s+(\d+)\s+failed)?(?:,\s+(\d+)\s+skipped)?.*\bin\s+[\d.]+s/); // pytest
  if (m) {
    const passed = Number(m[1]);
    const failed = Number(m[2] ?? 0);
    const skipped = Number(m[3] ?? 0);
    return { passed, failed, skipped, total: passed + failed + skipped };
  }
  m = o.match(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/); // dotnet
  if (m) return { failed: Number(m[1]), passed: Number(m[2]), skipped: Number(m[3]), total: Number(m[4]) };
  m = o.match(/(\d+)\s+passing[\s\S]*?(?:(\d+)\s+failing)?/); // mocha
  if (m) return { passed: Number(m[1]), failed: Number(m[2] ?? 0), total: Number(m[1]) + Number(m[2] ?? 0) };
  m = o.match(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/); // cargo
  if (m) return { passed: Number(m[1]), failed: Number(m[2]), skipped: Number(m[3]), total: Number(m[1]) + Number(m[2]) + Number(m[3]) };
  m = o.match(/<test-run[^>]*total="(\d+)"[^>]*passed="(\d+)"[^>]*failed="(\d+)"[^>]*skipped="(\d+)"/); // NUnit XML (Unity)
  if (m) return { total: Number(m[1]), passed: Number(m[2]), failed: Number(m[3]), skipped: Number(m[4]) };
  return {};
}

/** Runs a test command; timeoutMs (optional) is passed to runStep and wins over ctx.timeoutMs. */
export async function runTests(ctx: AdapterContext, command: string | null | undefined, label = "tests", timeoutMs?: number): Promise<TestReport> {
  if (!command) return { status: "not_executed", summary: "no automated tests are defined for this project" };
  const r = await runStep(ctx, command, label, timeoutMs);
  const counts = r.outcome ? parseTestCounts(r.outcome.output) : {};
  if (r.status === "passed" && counts.total === 0) {
    return { ...r, ...counts, status: "not_executed", summary: `${label}: the runner found 0 tests` };
  }
  if (r.status === "passed" && /no tests? (found|ran|to run)|0 tests/i.test(r.outcome?.output.slice(-3000) ?? "") && !counts.passed) {
    return { ...r, ...counts, status: "not_executed", summary: `${label}: no tests were executed` };
  }
  const detail = counts.total !== undefined ? ` (${counts.passed ?? 0}/${counts.total} passed${counts.failed ? `, ${counts.failed} failed` : ""})` : "";
  return { ...r, ...counts, summary: r.summary + detail };
}

async function waitForHttp(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && !signal?.aborted) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (r.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** Starts a preview server and waits until it answers HTTP. */
export async function startPreview(ctx: AdapterContext, command: string | null | undefined, url: string | null | undefined, timeoutMs = 90_000): Promise<PreviewResult> {
  const none = async () => {};
  if (!command) return { status: "not_applicable", url: null, summary: "no preview command", stop: none, logs: () => "" };
  ctx.onOutput?.("system", `$ ${command} (preview)`);
  const proc = startProcess({
    command,
    cwd: ctx.workspace,
    sandbox: ctx.sandbox,
    onOutput: (s, t) => ctx.onOutput?.(s, t),
  });
  ctx.audit?.({ command: `${command} (preview)`, cwd: ctx.workspace, sandboxed: proc.sandboxed, exitCode: null, durationMs: 0 });
  const stop = async () => proc.stop();
  let target = url ?? null;
  const end = Date.now() + timeoutMs;
  while (!target && Date.now() < end) {
    const m = proc.output().replace(/\x1b\[[0-9;]*m/g, "").match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?[^\s"')]*/);
    if (m) target = m[0].replace("0.0.0.0", "127.0.0.1");
    if (proc.child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!target) {
    proc.stop();
    return { status: "failed", url: null, summary: "preview server did not report a URL", stop, logs: proc.output };
  }
  const up = await waitForHttp(target, Math.max(5000, end - Date.now()), ctx.signal);
  if (!up) {
    proc.stop();
    return { status: "failed", url: target, summary: `preview did not respond at ${target}`, stop, logs: proc.output };
  }
  return { status: "passed", url: target, summary: `preview running at ${target}`, stop, logs: proc.output };
}

/**
 * Base class for command-driven adapters: subclasses implement detection and
 * capability discovery; execution is shared.
 */
export abstract class CommandAdapter implements ProjectAdapter {
  abstract id: string;
  abstract name: string;
  priority = 10;
  abstract detect(workspace: string): Promise<boolean>;
  abstract discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities>;

  protected async commands(ctx: AdapterContext): Promise<ProjectCommands> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    const o = ctx.overrides ?? {};
    const pick = (k: keyof ProjectCommands) => (o[k] !== undefined && o[k] !== null && o[k] !== "" ? o[k] : caps.commands[k]);
    return {
      install: pick("install"),
      build: pick("build"),
      test: pick("test"),
      lint: pick("lint"),
      typecheck: pick("typecheck"),
      e2e: pick("e2e"),
      preview: pick("preview"),
      previewUrl: pick("previewUrl"),
    };
  }

  async installDependencies(ctx: AdapterContext): Promise<CommandResult> {
    return runStep(ctx, (await this.commands(ctx)).install, "install", 30 * 60_000);
  }
  async build(ctx: AdapterContext): Promise<CommandResult> {
    return runStep(ctx, (await this.commands(ctx)).build, "build");
  }
  async test(ctx: AdapterContext): Promise<TestReport> {
    return runTests(ctx, (await this.commands(ctx)).test, "unit tests");
  }
  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    return runStep(ctx, (await this.commands(ctx)).lint, "lint");
  }
  async typecheck(ctx: AdapterContext): Promise<ValidationReport> {
    return runStep(ctx, (await this.commands(ctx)).typecheck, "typecheck");
  }
  async e2e(ctx: AdapterContext): Promise<TestReport> {
    return runTests(ctx, (await this.commands(ctx)).e2e, "e2e tests");
  }
  async launchPreview(ctx: AdapterContext): Promise<PreviewResult> {
    const c = await this.commands(ctx);
    return startPreview(ctx, c.preview, c.previewUrl);
  }
  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out: ProjectArtifact[] = [];
    for (const d of ["dist", "build", "out"]) {
      const p = join(ctx.workspace, d);
      if (existsSync(p) && statSync(p).isDirectory()) out.push({ kind: "build", name: d, workerPath: p, uploaded: false });
    }
    return out;
  }
  qualityGates(_caps: ProjectCapabilities): GateId[] {
    return DEFAULT_GATES;
  }
}
