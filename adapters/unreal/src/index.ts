import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CommandAdapter,
  findFiles,
  readJson,
  runStep,
  type AdapterContext,
  type CommandResult,
  type PreviewResult,
  type ProjectArtifact,
  type ProjectCapabilities,
  type TestReport,
  type ValidationReport,
} from "@aicrew/project-sdk";
import type { SandboxPolicy } from "@aicrew/security";
import type { GateId } from "@aicrew/shared";

function uprojectFile(workspace: string): string | null {
  try {
    const f = readdirSync(workspace).filter((e) => e.endsWith(".uproject")).sort();
    return f.length ? join(workspace, f[0]) : null;
  } catch {
    return null;
  }
}

function engineInstallRoots(): string[] {
  if (process.platform === "darwin") return ["/Users/Shared/Epic Games"];
  if (process.platform === "win32") return ["C:\\Program Files\\Epic Games", "D:\\Program Files\\Epic Games"];
  return [join(homedir(), "UnrealEngine"), "/opt/UnrealEngine", join(homedir(), "Epic Games")];
}

const isEngineRoot = (p: string) => existsSync(join(p, "Engine", "Build", "BatchFiles"));

export function runUatPath(engine: string): string {
  return join(engine, "Engine", "Build", "BatchFiles", process.platform === "win32" ? "RunUAT.bat" : "RunUAT.sh");
}

export function unrealEditorCmdPath(engine: string): string {
  if (process.platform === "win32") return join(engine, "Engine", "Binaries", "Win64", "UnrealEditor-Cmd.exe");
  if (process.platform === "darwin") {
    const cmd = join(engine, "Engine", "Binaries", "Mac", "UnrealEditor-Cmd");
    return existsSync(cmd) ? cmd : join(engine, "Engine", "Binaries", "Mac", "UnrealEditor.app", "Contents", "MacOS", "UnrealEditor");
  }
  return join(engine, "Engine", "Binaries", "Linux", "UnrealEditor-Cmd");
}

export interface UnrealEngineLocation {
  root: string | null;
  association: string | null;
  installed: string[];
  note: string | null;
  blocker: string | null;
}

/** Locates the engine from UE_ROOT or the default launcher install folders (UE_<association>). */
export function locateUnrealEngine(association: string | null, env: NodeJS.ProcessEnv = process.env): UnrealEngineLocation {
  if (env.UE_ROOT) {
    if (isEngineRoot(env.UE_ROOT)) return { root: env.UE_ROOT, association, installed: [], note: `Using UE_ROOT ${env.UE_ROOT}`, blocker: null };
    return { root: null, association, installed: [], note: null, blocker: `UE_ROOT=${env.UE_ROOT} is not an Unreal Engine installation (Engine/Build/BatchFiles missing)` };
  }
  const installed: Array<{ version: string; root: string }> = [];
  for (const base of engineInstallRoots()) {
    if (isEngineRoot(base)) installed.push({ version: "source", root: base });
    let entries: string[] = [];
    try {
      entries = readdirSync(base);
    } catch {
      continue;
    }
    for (const e of entries) {
      const m = e.match(/^UE_(\d+\.\d+)/);
      if (m && isEngineRoot(join(base, e))) installed.push({ version: m[1], root: join(base, e) });
    }
  }
  const versions = installed.map((i) => i.version);
  const assocVersion = association && /^\d+\.\d+/.test(association) ? association.match(/^\d+\.\d+/)![0] : null;
  if (assocVersion) {
    const hit = installed.find((i) => i.version === assocVersion);
    if (hit) return { root: hit.root, association, installed: versions, note: null, blocker: null };
    return {
      root: null,
      association,
      installed: versions,
      note: null,
      blocker: `Unreal Engine ${assocVersion} not found${versions.length ? ` (installed: ${versions.join(", ")})` : ""}; install it or set UE_ROOT. Another engine version is not used automatically.`,
    };
  }
  if (association) {
    return { root: null, association, installed: versions, note: null, blocker: `Project uses a custom/source engine (${association}); set UE_ROOT to its root directory.` };
  }
  const best = installed.filter((i) => i.version !== "source").sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))[0] ?? installed[0];
  if (best) return { root: best.root, association, installed: versions, note: `No EngineAssociation in .uproject; using ${best.root}.`, blocker: null };
  return { root: null, association, installed: versions, note: null, blocker: "No Unreal Engine installation found (set UE_ROOT)" };
}

/** Parses the Automation report (index.json) or log lines into test counts. */
export function parseUnrealAutomation(reportJson: string, log: string): { total?: number; passed?: number; failed?: number; skipped?: number } {
  try {
    const j = JSON.parse(reportJson.replace(/^\uFEFF/, "")) as { succeeded?: number; succeededWithWarnings?: number; failed?: number; notRun?: number };
    if (typeof j.succeeded === "number") {
      const passed = j.succeeded + (j.succeededWithWarnings ?? 0);
      const failed = j.failed ?? 0;
      const skipped = j.notRun ?? 0;
      return { passed, failed, skipped, total: passed + failed + skipped };
    }
  } catch {
    /* fall back to log */
  }
  const ok = (log.match(/Test Completed\. Result=\{Success\}/g) ?? []).length;
  const bad = (log.match(/Test Completed\. Result=\{(Fail|Failed|Error)\}/g) ?? []).length;
  if (ok + bad > 0) return { passed: ok, failed: bad, total: ok + bad };
  const none = /No automation tests matched|Found 0 automation tests/i.test(log);
  return none ? { total: 0, passed: 0, failed: 0 } : {};
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Unreal Engine projects: BuildCookRun builds and Automation tests through the engine tools. */
export class UnrealAdapter extends CommandAdapter {
  id = "unreal";
  name = "Unreal Engine";
  priority = 60;

  async detect(workspace: string): Promise<boolean> {
    return uprojectFile(workspace) !== null;
  }

  private engine(workspace: string): UnrealEngineLocation {
    const up = uprojectFile(workspace);
    const assoc = up ? (readJson<{ EngineAssociation?: string }>(up)?.EngineAssociation ?? null) : null;
    return locateUnrealEngine(assoc || null);
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const up = uprojectFile(workspace);
    const loc = this.engine(workspace);
    const notes: string[] = [];
    const blockers: string[] = [];
    if (!up) blockers.push("no .uproject file in the workspace root");
    if (loc.note) notes.push(loc.note);
    if (loc.blocker) blockers.push(loc.blocker);
    const hasCpp = findFiles(workspace, (r) => /^Source[\\/].*\.(cpp|h)$/.test(r), 6, 1).length > 0;
    const hasTests = findFiles(workspace, (r) => /^(Source|Plugins)[\\/].*\.(cpp)$/.test(r) && /Test/i.test(r), 8, 1).length > 0;
    notes.push(hasCpp ? "C++ project (Source/)." : "Blueprint-only project (no Source/).");
    notes.push("Lint is not applicable; e2e (functional tests on maps) is not run by this adapter.");
    const engine = loc.root ?? "<UE_ROOT>";
    const uproject = up ?? "<project>.uproject";
    const report = join(ctx?.artifactsDir ?? join(workspace, "Saved", "aicrew"), "unreal-automation");
    return {
      adapter: this.id,
      languages: hasCpp ? ["cpp", "blueprint"] : ["blueprint"],
      frameworks: ["unreal"],
      commands: {
        install: null,
        build: `${q(runUatPath(engine))} BuildCookRun -project=${q(uproject)} -noP4 -build -skipcook -utf8output`,
        test: `${q(unrealEditorCmdPath(engine))} ${q(uproject)} -ExecCmds="Automation RunTests Project;Quit" -unattended -nullrhi -nosplash -nopause -log -ReportExportPath=${q(report)}`,
        lint: null,
        typecheck: null,
        e2e: null,
        preview: null,
        previewUrl: null,
      },
      requiredWorkerCapabilities: ["unreal"],
      gui: "game",
      hasTests,
      notes,
      blockers,
    };
  }

  private unrealContext(ctx: AdapterContext): AdapterContext {
    const h = homedir();
    const dirs =
      process.platform === "darwin"
        ? [join(h, "Library", "Application Support", "Epic"), join(h, "Library", "Preferences", "Unreal Engine"), join(h, "Library", "Logs", "Unreal Engine")]
        : process.platform === "win32"
          ? [join(process.env.LOCALAPPDATA ?? join(h, "AppData", "Local"), "UnrealEngine"), join(process.env.APPDATA ?? join(h, "AppData", "Roaming"), "Unreal Engine")]
          : [join(h, ".config", "Epic")];
    const extra = dirs.filter((d) => process.platform === "darwin" || existsSync(d));
    const sandbox: SandboxPolicy = {
      ...ctx.sandbox,
      writablePaths: [...ctx.sandbox.writablePaths],
      extraWritable: [...(ctx.sandbox.extraWritable ?? []), ...extra, ctx.artifactsDir],
      readablePaths: [...(ctx.sandbox.readablePaths ?? []), ...extra, ctx.artifactsDir],
    };
    return { ...ctx, sandbox };
  }

  private async blocked(ctx: AdapterContext): Promise<{ caps: ProjectCapabilities; blocked: CommandResult | null }> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    return { caps, blocked: caps.blockers.length ? { status: "blocked", summary: `Unreal: ${caps.blockers.join("; ")}` } : null };
  }

  async installDependencies(ctx: AdapterContext): Promise<CommandResult> {
    const { blocked } = await this.blocked(ctx);
    if (blocked) return blocked;
    return { status: "not_applicable", summary: "Unreal projects have no separate dependency install step" };
  }

  async build(ctx: AdapterContext): Promise<CommandResult> {
    if (ctx.overrides?.build) return runStep(this.unrealContext(ctx), ctx.overrides.build, "build");
    const { caps, blocked } = await this.blocked(ctx);
    if (blocked) return blocked;
    mkdirSync(ctx.artifactsDir, { recursive: true });
    const r = await runStep(this.unrealContext(ctx), caps.commands.build, "build (BuildCookRun)", 120 * 60_000);
    if (r.status === "failed" && r.outcome) {
      const errs = r.outcome.output.split(/\r?\n/).filter((l) => /\berror\b[: ]/i.test(l) && !/0 error/i.test(l)).slice(0, 10);
      if (errs.length) return { ...r, summary: `${r.summary}:\n${errs.join("\n")}` };
    }
    return r;
  }

  async typecheck(ctx: AdapterContext): Promise<ValidationReport> {
    // Compilation evidence comes from the build (UBT); report the same result for the compilation gate.
    return this.build(ctx);
  }

  async test(ctx: AdapterContext): Promise<TestReport> {
    if (ctx.overrides?.test) return { ...(await runStep(this.unrealContext(ctx), ctx.overrides.test, "automation tests")) };
    const { caps, blocked } = await this.blocked(ctx);
    if (blocked) return blocked;
    mkdirSync(ctx.artifactsDir, { recursive: true });
    const r = await runStep(this.unrealContext(ctx), caps.commands.test, "automation tests", 90 * 60_000);
    if (r.status === "blocked") return r;
    const report = readText(join(ctx.artifactsDir, "unreal-automation", "index.json"));
    const counts = parseUnrealAutomation(report, r.outcome?.output ?? "");
    if (counts.total === undefined) {
      return { ...r, status: "failed", summary: `automation tests: no automation report produced (exit ${r.outcome?.exitCode ?? "?"})` };
    }
    if (counts.total === 0) return { ...r, ...counts, status: "not_executed", summary: "automation tests: no project automation tests found" };
    const failed = (counts.failed ?? 0) > 0;
    return { ...r, ...counts, status: failed ? "failed" : "passed", summary: `automation tests ${failed ? "failed" : "passed"} (${counts.passed}/${counts.total} passed${counts.failed ? `, ${counts.failed} failed` : ""})` };
  }

  async e2e(ctx: AdapterContext): Promise<TestReport> {
    if (ctx.overrides?.e2e) return runStep(this.unrealContext(ctx), ctx.overrides.e2e, "e2e tests");
    const { blocked } = await this.blocked(ctx);
    if (blocked) return blocked;
    return { status: "not_executed", summary: "Unreal functional/e2e tests are not run automatically (define an e2e override command)" };
  }

  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    if (ctx.overrides?.lint) return runStep(this.unrealContext(ctx), ctx.overrides.lint, "lint");
    const { blocked } = await this.blocked(ctx);
    if (blocked) return blocked;
    return { status: "not_applicable", summary: "no lint gate for Unreal projects" };
  }

  async launchPreview(ctx: AdapterContext): Promise<PreviewResult> {
    const { blocked } = await this.blocked(ctx);
    const none = async () => {};
    if (blocked) return { status: "blocked", url: null, summary: blocked.summary, stop: none, logs: () => "" };
    return { status: "not_applicable", url: null, summary: "Unreal projects have no web preview", stop: none, logs: () => "" };
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out: ProjectArtifact[] = [];
    const report = join(ctx.artifactsDir, "unreal-automation");
    if (existsSync(report)) out.push({ kind: "report", name: "unreal-automation", workerPath: report, uploaded: false });
    for (const [rel, kind] of [[["Saved", "Logs"], "log"], [["Saved", "StagedBuilds"], "build"], [["Binaries"], "build"]] as const) {
      const p = join(ctx.workspace, ...rel);
      if (existsSync(p) && statSync(p).isDirectory()) out.push({ kind, name: rel.join("/"), workerPath: p, uploaded: false });
    }
    return out;
  }

  qualityGates(): GateId[] {
    return ["requirements", "compilation", "build", "unit_tests", "e2e_tests", "code_review", "security", "documentation", "regression", "visual", "performance"];
  }
}

export default () => new UnrealAdapter();
