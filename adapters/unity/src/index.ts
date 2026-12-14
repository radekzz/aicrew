import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CommandAdapter,
  fileExists,
  findFiles,
  parseTestCounts,
  runStep,
  runTests,
  type AdapterContext,
  type CommandResult,
  type PreviewResult,
  type ProjectArtifact,
  type ProjectCapabilities,
  type TestReport,
  type ValidationReport,
} from "@aicrew/project-sdk";
import type { SandboxPolicy } from "@aicrew/security";
import { TRANSIENT_ENVIRONMENT_FAILURE, type GateId } from "@aicrew/shared";

// ---------------------------------------------------------------------------
// Project inspection
// ---------------------------------------------------------------------------

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** Reads `m_EditorVersion` from ProjectSettings/ProjectVersion.txt. */
export function unityProjectVersion(workspace: string): string | null {
  const m = readText(join(workspace, "ProjectSettings", "ProjectVersion.txt")).match(/^m_EditorVersion:\s*(\S+)/m);
  return m ? m[1] : null;
}

const majorMinor = (v: string) => v.split(".").slice(0, 2).join(".");

export interface UnityEditorLocation {
  /** Path to the editor executable, or null when no usable editor was found. */
  path: string | null;
  /** Version of the located editor. */
  version: string | null;
  /** Installed versions found while searching. */
  installed: string[];
  note: string | null;
  blocker: string | null;
}

function editorExecutable(root: string, version: string): string {
  if (process.platform === "darwin") return join(root, version, "Unity.app", "Contents", "MacOS", "Unity");
  if (process.platform === "win32") return join(root, version, "Editor", "Unity.exe");
  return join(root, version, "Editor", "Unity");
}

function defaultEditorRoots(): string[] {
  if (process.platform === "darwin") return ["/Applications/Unity/Hub/Editor"];
  if (process.platform === "win32") return ["C:\\Program Files\\Unity\\Hub\\Editor"];
  return [join(homedir(), "Unity", "Hub", "Editor")];
}

function listVersions(root: string): string[] {
  try {
    return readdirSync(root).filter((v) => /^\d+\.\d+\.\d+/.test(v) && existsSync(editorExecutable(root, v)));
  } catch {
    return [];
  }
}

/** Resolves a UNITY_PATH value (executable, Unity.app bundle or Hub editor root). */
function fromUnityPath(value: string, version: string | null): { exe?: string; root?: string } {
  if (!existsSync(value)) return {};
  const st = statSync(value);
  if (st.isFile()) return { exe: value };
  if (value.endsWith(".app")) {
    const exe = join(value, "Contents", "MacOS", "Unity");
    return existsSync(exe) ? { exe } : {};
  }
  for (const rel of [["Editor", "Unity.exe"], ["Editor", "Unity"], ["Unity.app", "Contents", "MacOS", "Unity"]]) {
    const exe = join(value, ...rel);
    if (existsSync(exe)) return { exe };
  }
  if (version !== null) return { root: value };
  return {};
}

let cliCache: { at: number; editors: Array<{ version: string; exe: string }> } | null = null;

/** Fallback discovery through the `unity` CLI (`unity editors --installed --json`), cached for a minute. */
function editorsFromCli(): Array<{ version: string; exe: string }> {
  if (cliCache && Date.now() - cliCache.at < 60_000) return cliCache.editors;
  const editors = queryUnityCli();
  cliCache = { at: Date.now(), editors };
  return editors;
}

function queryUnityCli(): Array<{ version: string; exe: string }> {
  const cli = [join(homedir(), ".unity", "bin", "unity"), "unity"];
  for (const c of cli) {
    if (c.includes("/") && !existsSync(c)) continue;
    try {
      const raw = execFileSync(c, ["editors", "--installed", "--json", "--no-banner"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
      const parsed = JSON.parse(raw) as { data?: { items?: Array<{ version?: string; location?: string }> } };
      const out: Array<{ version: string; exe: string }> = [];
      for (const it of parsed.data?.items ?? []) {
        if (!it.version || !it.location) continue;
        const exe = it.location.endsWith(".app") ? join(it.location, "Contents", "MacOS", "Unity") : it.location;
        if (existsSync(exe)) out.push({ version: it.version, exe });
      }
      return out;
    } catch {
      /* CLI not available */
    }
  }
  return [];
}

/**
 * Locates the Unity editor matching the project version. Never silently
 * switches to another major/minor version; a different patch of the same
 * major.minor is accepted with a note.
 */
export function locateUnityEditor(version: string | null, env: NodeJS.ProcessEnv = process.env): UnityEditorLocation {
  const roots = [...defaultEditorRoots()];
  if (env.UNITY_PATH) {
    const r = fromUnityPath(env.UNITY_PATH, version);
    if (r.exe) return { path: r.exe, version, installed: [], note: `Using UNITY_PATH editor ${r.exe}`, blocker: null };
    if (r.root) roots.unshift(r.root);
  }
  const candidates = new Map<string, string>();
  for (const root of roots) for (const v of listVersions(root)) if (!candidates.has(v)) candidates.set(v, editorExecutable(root, v));
  if (version && !candidates.has(version)) for (const e of editorsFromCli()) if (!candidates.has(e.version)) candidates.set(e.version, e.exe);
  const installed = [...candidates.keys()].sort();

  if (!version) {
    return { path: null, version: null, installed, note: null, blocker: "ProjectSettings/ProjectVersion.txt has no m_EditorVersion" };
  }
  const exact = candidates.get(version);
  if (exact) return { path: exact, version, installed, note: null, blocker: null };
  const sameMinor = installed.filter((v) => majorMinor(v) === majorMinor(version)).sort().reverse();
  if (sameMinor.length) {
    const v = sameMinor[0];
    return {
      path: candidates.get(v)!,
      version: v,
      installed,
      note: `Unity ${version} is not installed; using ${v} (same ${majorMinor(version)} stream, different patch).`,
      blocker: null,
    };
  }
  return {
    path: null,
    version: null,
    installed,
    note: null,
    blocker: `Unity ${version} is not installed on this worker${installed.length ? ` (installed: ${installed.join(", ")})` : " (no Unity editors found)"}; install it via Unity Hub or set UNITY_PATH. A different major/minor version is not used automatically.`,
  };
}

interface TestAssemblies {
  editMode: boolean;
  playMode: boolean;
}

/** Finds test assemblies (asmdefs referencing the Unity Test Framework) and legacy Editor test folders. */
export function unityTestAssemblies(workspace: string): TestAssemblies {
  const res: TestAssemblies = { editMode: false, playMode: false };
  for (const rel of findFiles(workspace, (r) => /^(Assets|Packages)[\\/].*\.asmdef$/.test(r), 10, 500)) {
    const text = readText(join(workspace, rel));
    if (!/UnityEngine\.TestRunner|nunit\.framework\.dll|UNITY_INCLUDE_TESTS/.test(text)) continue;
    let platforms: string[] = [];
    try {
      platforms = (JSON.parse(text) as { includePlatforms?: string[] }).includePlatforms ?? [];
    } catch {
      /* malformed asmdef */
    }
    if (platforms.length === 1 && platforms[0] === "Editor") res.editMode = true;
    else res.playMode = true;
  }
  if (!res.editMode) {
    const legacy = findFiles(workspace, (r) => /^Assets[\\/](.*[\\/])?Editor[\\/].*\.cs$/.test(r), 10, 200);
    if (legacy.some((rel) => /\[(Test|UnityTest)\b/.test(readText(join(workspace, rel))))) res.editMode = true;
  }
  return res;
}

/** Finds a static parameterless editor method that calls BuildPipeline.BuildPlayer (for -executeMethod). */
export function findUnityBuildMethod(workspace: string): string | null {
  const files = findFiles(workspace, (r) => /^Assets[\\/](.*[\\/])?Editor[\\/].*\.cs$/.test(r), 10, 500);
  for (const rel of files) {
    const text = readText(join(workspace, rel));
    const idx = text.indexOf("BuildPipeline.BuildPlayer");
    if (idx < 0) continue;
    const before = text.slice(0, idx);
    const methods = [...before.matchAll(/static\s+(?:void|\w+)\s+(\w+)\s*\(\s*\)/g)];
    const classes = [...before.matchAll(/\bclass\s+(\w+)/g)];
    const ns = before.match(/\bnamespace\s+([\w.]+)/);
    const method = methods.at(-1)?.[1];
    const cls = classes.at(-1)?.[1];
    if (method && cls) return `${ns ? `${ns[1]}.` : ""}${cls}.${method}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Log analysis
// ---------------------------------------------------------------------------

const LICENSE_RE = /No valid Unity Editor license|LicensingClient[^\n]*(fail|error|timed out|not found)|License (activation|validation|initialization) (has )?failed|Unity license[^\n]*(not|in)valid/i;
const LOCK_RE = /another Unity instance is running with this project open|It looks like another Unity instance is running/i;

export function analyzeUnityLog(log: string): { licensing: boolean; locked: boolean; compileErrors: string[]; compilerFailure: boolean } {
  const compileErrors = [...new Set(log.split(/\r?\n/).filter((l) => /error CS\d+/.test(l)).map((l) => l.trim()))];
  return {
    licensing: LICENSE_RE.test(log),
    locked: LOCK_RE.test(log),
    compileErrors,
    compilerFailure: compileErrors.length > 0 || /Scripts have compiler errors/.test(log),
  };
}

/**
 * C# compiler-server failure, not a code error: the compiler could not open Bee's response file
 * (error CS2011 on Library/Bee/....rsp), e.g. because a shared Roslyn server confined to another
 * sandbox answered. Only this exact signature is recognised.
 */
export function isSharedCompilerServerFailure(text: string): boolean {
  return /error CS2011\b[^\n]*Library[\\/]Bee[\\/][^\n]*\.rsp2?\b/.test(text);
}

/** Turns a compiler-server failure into a blocked (environment) result; other results are returned as they are. */
export function classifyUnityEnvironment<T extends CommandResult>(r: T, label: string, log = ""): T {
  if (r.status !== "failed") return r;
  if (!isSharedCompilerServerFailure(`${log}\n${r.outcome?.output ?? ""}`)) return r;
  return { ...r, status: "blocked", summary: `${label}: ${TRANSIENT_ENVIRONMENT_FAILURE}: the C# compiler server could not open Unity's response files (error CS2011 on Library/Bee/*.rsp); not a code error` };
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;

function unityWritableDirs(): string[] {
  const h = homedir();
  return [join(h, "Library", "Unity"), join(h, "Library", "Logs", "Unity"), join(h, ".local", "share", "unity3d"), join(h, "Library", "Application Support", "Unity"), join(h, ".config", "unity3d")];
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Unity projects. Runs the editor in batch mode for compilation checks,
 * EditMode/PlayMode tests and scripted builds. Never edits Unity assets.
 */
export class UnityAdapter extends CommandAdapter {
  id = "unity";
  name = "Unity";
  priority = 60;

  async detect(workspace: string): Promise<boolean> {
    return fileExists(workspace, "ProjectSettings", "ProjectVersion.txt") && fileExists(workspace, "Assets");
  }

  private editor(workspace: string): UnityEditorLocation {
    return locateUnityEditor(unityProjectVersion(workspace));
  }

  private paths(workspace: string, artifactsDir: string | undefined) {
    const dir = artifactsDir ?? join(workspace, "Logs", "aicrew");
    return {
      dir,
      editResults: join(dir, "editmode-results.xml"),
      playResults: join(dir, "playmode-results.xml"),
      editLog: join(dir, "unity-editmode.log"),
      playLog: join(dir, "unity-playmode.log"),
      compileLog: join(dir, "unity-compile.log"),
      buildLog: join(dir, "unity-build.log"),
    };
  }

  private cmd(exe: string, workspace: string, args: string): string {
    return `${q(exe)} -batchmode ${args} -projectPath ${q(workspace)}`;
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const version = unityProjectVersion(workspace);
    const loc = locateUnityEditor(version);
    const tests = unityTestAssemblies(workspace);
    const buildMethod = findUnityBuildMethod(workspace);
    const p = this.paths(workspace, ctx?.artifactsDir);
    const notes: string[] = [];
    const blockers: string[] = [];
    if (version) notes.push(`Project editor version: ${version}`);
    if (loc.note) notes.push(loc.note);
    if (loc.blocker) blockers.push(loc.blocker);
    if (!tests.editMode) notes.push("No EditMode test assembly found.");
    if (!tests.playMode) notes.push("No PlayMode test assembly found.");
    notes.push(buildMethod ? `Build via -executeMethod ${buildMethod}.` : "No editor build script (BuildPipeline.BuildPlayer) found; build gate = compile check.");
    if (existsSync(join(workspace, "Temp", "UnityLockfile"))) notes.push("Temp/UnityLockfile exists: the project may be open in another editor instance.");

    const exe = loc.path ?? "<unity-editor>";
    const compile = this.cmd(exe, workspace, `-quit -nographics -logFile ${q(p.compileLog)}`);
    return {
      adapter: this.id,
      languages: ["csharp"],
      frameworks: ["unity"],
      commands: {
        install: null,
        build: buildMethod ? this.cmd(exe, workspace, `-quit -nographics -executeMethod ${buildMethod} -logFile ${q(p.buildLog)}`) : compile,
        typecheck: compile,
        test: tests.editMode ? this.cmd(exe, workspace, `-nographics -runTests -testPlatform EditMode -testResults ${q(p.editResults)} -logFile ${q(p.editLog)}`) : null,
        e2e: tests.playMode ? this.cmd(exe, workspace, `-runTests -testPlatform PlayMode -testResults ${q(p.playResults)} -logFile ${q(p.playLog)}`) : null,
        lint: null,
        preview: null,
        previewUrl: null,
      },
      requiredWorkerCapabilities: ["unity"],
      gui: "game",
      hasTests: tests.editMode || tests.playMode,
      notes,
      blockers,
    };
  }

  /** Context with a Unity-specific sandbox (extra writable editor dirs + artifacts dir); ctx is not mutated. */
  private unityContext(ctx: AdapterContext, editorPath: string | null): AdapterContext {
    const extra = unityWritableDirs().filter((d) => process.platform === "darwin" || existsSync(d));
    const sandbox: SandboxPolicy = {
      ...ctx.sandbox,
      writablePaths: [...ctx.sandbox.writablePaths],
      extraWritable: [...(ctx.sandbox.extraWritable ?? []), ...extra, ctx.artifactsDir],
      readablePaths: [...(ctx.sandbox.readablePaths ?? []), ...extra, ctx.artifactsDir, ...(editorPath ? [editorPath] : [])],
    };
    return { ...ctx, sandbox };
  }

  /** Runs a Unity batch-mode command and classifies the result from exit code + log. */
  private async runUnity(ctx: AdapterContext, command: string, label: string, logFile: string, timeoutMs = 60 * 60_000): Promise<CommandResult & { log: string }> {
    mkdirSync(ctx.artifactsDir, { recursive: true });
    rmSync(logFile, { force: true });
    const loc = this.editor(ctx.workspace);
    const r = await runStep(this.unityContext(ctx, loc.path), command, label, timeoutMs);
    const log = readText(logFile) || r.outcome?.output || "";
    if (r.status === "blocked") return { ...r, log };
    const a = analyzeUnityLog(log);
    if (isSharedCompilerServerFailure(log) || isSharedCompilerServerFailure(r.outcome?.output ?? "")) return { ...classifyUnityEnvironment({ ...r, status: "failed" }, label, log), log };
    if (a.licensing) return { ...r, log, status: "blocked", summary: `${label}: Unity licensing failed (no valid Unity Editor license on this worker; activate a license via Unity Hub)` };
    if (a.locked) return { ...r, log, status: "blocked", summary: `${label}: project is open in another Unity editor instance` };
    if (a.compilerFailure) {
      const lines = a.compileErrors.slice(0, 15);
      return { ...r, log, status: "failed", summary: `${label}: C# compilation errors${lines.length ? `:\n${lines.join("\n")}${a.compileErrors.length > lines.length ? `\n... ${a.compileErrors.length - lines.length} more` : ""}` : " (Scripts have compiler errors)"}` };
    }
    return { ...r, log };
  }

  private async preflight(ctx: AdapterContext): Promise<{ caps: ProjectCapabilities; blocked: CommandResult | null }> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    return { caps, blocked: caps.blockers.length ? { status: "blocked", summary: caps.blockers.join("; ") } : null };
  }

  private async unityTests(ctx: AdapterContext, platform: "EditMode" | "PlayMode", command: string | null | undefined, override: string | null | undefined): Promise<TestReport> {
    const label = `${platform} tests`;
    if (override) return classifyUnityEnvironment(await runTests(this.unityContext(ctx, null), override, label), label);
    const { blocked } = await this.preflight(ctx);
    if (!command) return { status: "not_executed", summary: `no ${platform} test assembly found in this Unity project` };
    if (blocked) return blocked;
    const p = this.paths(ctx.workspace, ctx.artifactsDir);
    const results = platform === "EditMode" ? p.editResults : p.playResults;
    const logFile = platform === "EditMode" ? p.editLog : p.playLog;
    rmSync(results, { force: true });
    const r = await this.runUnity(ctx, command, label, logFile, 90 * 60_000);
    if (r.status === "blocked") return r;
    const xml = readText(results);
    if (!xml) {
      return { ...r, status: "failed", summary: r.status === "failed" && /compilation errors/.test(r.summary) ? r.summary : `${label}: result file ${results} was not produced (exit ${r.outcome?.exitCode ?? "?"})` };
    }
    const counts = parseTestCounts(xml);
    if (counts.total === undefined) return { ...r, status: "failed", summary: `${label}: could not parse NUnit results in ${results}` };
    if (counts.total === 0) return { ...r, ...counts, status: "not_executed", summary: `${label}: the runner found 0 tests` };
    const failed = (counts.failed ?? 0) > 0 || r.outcome?.exitCode !== 0;
    return {
      ...r,
      ...counts,
      status: failed ? "failed" : "passed",
      summary: `${label} ${failed ? "failed" : "passed"} (${counts.passed}/${counts.total} passed${counts.failed ? `, ${counts.failed} failed` : ""}${counts.skipped ? `, ${counts.skipped} skipped` : ""})`,
    };
  }

  async installDependencies(_ctx: AdapterContext): Promise<CommandResult> {
    return { status: "not_applicable", summary: "Unity resolves packages (Packages/manifest.json) during editor import" };
  }

  async typecheck(ctx: AdapterContext): Promise<ValidationReport> {
    if (ctx.overrides?.typecheck) return classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides.typecheck, "compile check"), "compile check");
    const { caps, blocked } = await this.preflight(ctx);
    if (blocked) return blocked;
    const r = await this.runUnity(ctx, caps.commands.typecheck!, "compile check", this.paths(ctx.workspace, ctx.artifactsDir).compileLog);
    const { log: _log, ...rest } = r;
    return rest;
  }

  async build(ctx: AdapterContext): Promise<CommandResult> {
    if (ctx.overrides?.build) return classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides.build, "build"), "build");
    const { caps, blocked } = await this.preflight(ctx);
    if (blocked) return blocked;
    const p = this.paths(ctx.workspace, ctx.artifactsDir);
    const scripted = Boolean(findUnityBuildMethod(ctx.workspace));
    const r = await this.runUnity(ctx, caps.commands.build!, scripted ? "build" : "build (compile check)", scripted ? p.buildLog : p.compileLog);
    const { log: _log, ...rest } = r;
    if (!scripted && rest.status === "passed") rest.summary += " (no editor build script; player build not executed)";
    return rest;
  }

  async test(ctx: AdapterContext): Promise<TestReport> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    const { log: _l, ...r } = (await this.unityTests(ctx, "EditMode", caps.commands.test, ctx.overrides?.test)) as TestReport & { log?: string };
    return r;
  }

  async e2e(ctx: AdapterContext): Promise<TestReport> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    const { log: _l, ...r } = (await this.unityTests(ctx, "PlayMode", caps.commands.e2e, ctx.overrides?.e2e)) as TestReport & { log?: string };
    return r;
  }

  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    if (ctx.overrides?.lint) return classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides.lint, "lint"), "lint");
    return { status: "not_applicable", summary: "no lint gate for Unity projects (compiler warnings are reported by the compile check)" };
  }

  async launchPreview(_ctx: AdapterContext): Promise<PreviewResult> {
    return { status: "not_applicable", url: null, summary: "Unity projects have no web preview; visual verification needs a player build or PlayMode capture", stop: async () => {}, logs: () => "" };
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out: ProjectArtifact[] = [];
    const p = this.paths(ctx.workspace, ctx.artifactsDir);
    for (const f of [p.editResults, p.playResults]) if (existsSync(f)) out.push({ kind: "report", name: f.split(/[\\/]/).pop()!, workerPath: f, uploaded: false, mimeType: "application/xml" });
    for (const f of [p.editLog, p.playLog, p.compileLog, p.buildLog]) if (existsSync(f)) out.push({ kind: "log", name: f.split(/[\\/]/).pop()!, workerPath: f, uploaded: false, mimeType: "text/plain" });
    const builds = join(ctx.workspace, "Builds");
    if (existsSync(builds) && statSync(builds).isDirectory()) out.push({ kind: "build", name: "Builds", workerPath: builds, uploaded: false });
    return out;
  }

  qualityGates(): GateId[] {
    return ["requirements", "compilation", "build", "unit_tests", "e2e_tests", "code_review", "security", "documentation", "regression", "visual", "performance"];
  }
}

export default () => new UnityAdapter();
