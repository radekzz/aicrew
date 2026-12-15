import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  CommandAdapter,
  fileExists,
  findFiles,
  IGNORED_DIRS,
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

const isUnityProjectDir = (dir: string) => fileExists(dir, "ProjectSettings", "ProjectVersion.txt") && fileExists(dir, "Assets");

/**
 * Directories never searched for a nested Unity project: the shared scan ignore list plus Unity and
 * native build outputs. Compared case-insensitively (Build/build, Builds/builds).
 */
const SKIP_PROJECT_SEARCH = new Set([...IGNORED_DIRS, "Logs", "Builds", "Pods", "DerivedData", "target", "out", "vendor"].map((d) => d.toLowerCase()));

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_PROJECT_SEARCH.has(e.name.toLowerCase()))
      .map((e) => join(dir, e.name));
  } catch {
    return [];
  }
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * All Unity projects (ProjectSettings/ProjectVersion.txt + Assets) in the workspace: the workspace
 * itself when it is one, else its subfolders up to depth 2 (repositories that keep the Unity
 * project next to other folders, e.g. `unity-game/`). Sorted shallowest first, then by code point.
 */
export function findUnityProjects(workspace: string): string[] {
  if (isUnityProjectDir(workspace)) return [workspace];
  const found: string[] = [];
  for (const d1 of subdirs(workspace)) {
    if (isUnityProjectDir(d1)) {
      found.push(d1);
      continue; // nested projects inside a Unity project are not searched
    }
    for (const d2 of subdirs(d1)) if (isUnityProjectDir(d2)) found.push(d2);
  }
  const depth = (p: string) => relative(workspace, p).split(/[\\/]/).length;
  return found.sort((a, b) => depth(a) - depth(b) || byCodePoint(a, b));
}

/** The Unity project directory of a workspace (the workspace or a subfolder up to depth 2), or null. */
export function unityProjectRoot(workspace: string): string | null {
  return findUnityProjects(workspace)[0] ?? null;
}

/** The directory the adapter treats as the Unity project: the detected root, else the workspace itself. */
const projectDir = (workspace: string) => unityProjectRoot(workspace) ?? workspace;

/** Root files that mark another ecosystem; a repository with one of them is not claimed for a nested Unity project. */
const ECOSYSTEM_FILES = new Set([
  "package.json", "pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile", "go.mod", "Cargo.toml",
  "pubspec.yaml", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "Gemfile", "composer.json",
  "CMakeLists.txt", "Package.swift", "global.json", "Directory.Build.props",
]);
const ECOSYSTEM_EXT_RE = /\.(sln|slnx|csproj|fsproj|vbproj|uproject|xcodeproj|xcworkspace)$/i;

/** True when the repository root carries a marker of another ecosystem (Node, Python, .NET, Unreal, Go, Rust ...). */
export function hasOtherEcosystemMarker(workspace: string): boolean {
  try {
    return readdirSync(workspace).some((n) => ECOSYSTEM_FILES.has(n) || ECOSYSTEM_EXT_RE.test(n));
  } catch {
    return false;
  }
}

function versionIn(dir: string): string | null {
  const m = readText(join(dir, "ProjectSettings", "ProjectVersion.txt")).match(/^m_EditorVersion:\s*(\S+)/m);
  return m ? m[1] : null;
}

/**
 * Reads `m_EditorVersion` from ProjectSettings/ProjectVersion.txt of the Unity project in the
 * workspace (see unityProjectRoot), falling back to the workspace itself.
 */
export function unityProjectVersion(workspace: string): string | null {
  return versionIn(projectDir(workspace));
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
  return testAssembliesIn(projectDir(workspace));
}

function testAssembliesIn(workspace: string): TestAssemblies {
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
  return buildMethodIn(projectDir(workspace));
}

function buildMethodIn(workspace: string): string | null {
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

/**
 * The Unity editor itself crashed (a native crash with its stack dump, e.g. inside the Burst compiler
 * during asset import), not a code error: the run failed without timing out, the log carries Unity's
 * native crash report and no C# compile error. The engine retries such a run a few times without
 * charging an attempt; a crash that repeats every time blocks the task as an environment failure.
 */
export function isUnityEditorCrash(text: string, outcome?: { exitCode: number | null; timedOut: boolean }): boolean {
  if (outcome && (outcome.timedOut || outcome.exitCode === 0)) return false;
  if (/error CS\d+/.test(text)) return false;
  return /^Obtained \d+ stack frames\.?\s*$|Received signal SIG(SEGV|BUS|ILL|ABRT)\b|^Crash!!!/m.test(text);
}

/**
 * A crashed Unity test run is an environment failure only when it left no failing test to report: the
 * editor can crash on quit after writing the NUnit results, and failing tests must still reach the agent.
 */
export function isTestRunCrashEnvironment(log: string, outcome: { exitCode: number | null; timedOut: boolean } | undefined, counts: { total?: number; failed?: number } | null): boolean {
  if (!isUnityEditorCrash(log, outcome)) return false;
  return !((counts?.total ?? 0) > 0 && (counts?.failed ?? 0) > 0);
}

/** Turns a compiler-server failure or an editor crash into a blocked (environment) result; other results are returned as they are. */
export function classifyUnityEnvironment<T extends CommandResult>(r: T, label: string, log = ""): T {
  if (r.status !== "failed") return r;
  const text = `${log}\n${r.outcome?.output ?? ""}`;
  if (isSharedCompilerServerFailure(text)) {
    return { ...r, status: "blocked", summary: `${label}: ${TRANSIENT_ENVIRONMENT_FAILURE}: the C# compiler server could not open Unity's response files (error CS2011 on Library/Bee/*.rsp); not a code error` };
  }
  if (isUnityEditorCrash(text, r.outcome)) {
    return { ...r, status: "blocked", summary: `${label}: ${TRANSIENT_ENVIRONMENT_FAILURE}: the Unity editor crashed (native crash report in the log, exit ${r.outcome?.exitCode ?? "?"}, no C# compile error); not a code error` };
  }
  return r;
}

/**
 * One Unity run at a time per worker process: compile checks, builds, EditMode and PlayMode/e2e runs
 * (which start the editor and often the game player) wait for each other in FIFO order, so parallel
 * tasks never run the game twice at once or load several editors into memory. The wait does not count
 * toward the run's timeout. A run whose task is cancelled while waiting returns without starting Unity.
 * A project lint override is serialized too (it may start the editor). Workers in separate processes, and
 * projects that run Unity through another adapter (generic, dotnet), are not coordinated.
 */
let unityQueue: Promise<void> = Promise.resolve();
let unityWaiting = 0;

export async function withUnityRun<T extends CommandResult>(label: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const previous = unityQueue;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  // The next run waits for this one and, through `previous`, for every run queued before it.
  unityQueue = previous.then(() => mine);
  unityWaiting++;
  try {
    const aborted = await new Promise<boolean>((resolve) => {
      if (signal?.aborted) return resolve(true);
      const onAbort = () => resolve(true);
      signal?.addEventListener("abort", onAbort, { once: true });
      void previous.then(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(false);
      });
    });
    unityWaiting--;
    if (aborted) return { status: "failed", summary: `${label}: cancelled while waiting for another Unity run` } as T;
    return await run();
  } finally {
    release();
  }
}

/** Runs waiting for the lock (not yet started) in this process, for tests and diagnostics. */
export function unityRunsQueued(): number {
  return unityWaiting;
}

/**
 * Timeouts of Unity runs (editor start, asset import and compilation of a cold Library/ take tens
 * of minutes). They also apply to project command overrides (e.g. `bash unity-game/tools/build.sh`),
 * which run the same editor. ctx.timeoutMs is a generic default for command adapters; it is only
 * honoured when it is larger, because a shorter limit would abort a normal Unity run as "timed out".
 * Lint is not a Unity run and keeps the default timeout.
 */
export const UNITY_TIMEOUTS = { compile: 60 * 60_000, build: 60 * 60_000, tests: 90 * 60_000 } as const;

export function unityTimeout(ctx: Pick<AdapterContext, "timeoutMs">, kind: keyof typeof UNITY_TIMEOUTS): number {
  return Math.max(UNITY_TIMEOUTS[kind], ctx.timeoutMs ?? 0);
}

/**
 * Quotes a path for the command shell. POSIX (/bin/sh): single quotes, so `$`, backticks and `"` in a
 * folder name are literal. Windows (cmd.exe): double quotes; paths cannot contain `"` there, and
 * cmd.exe does not treat single quotes as quoting.
 */
export function shellQuote(s: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `"${s}"` : `'${s.replace(/'/g, "'\\''")}'`;
}

const q = (s: string) => shellQuote(s);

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

  /**
   * A Unity project at the workspace root is always claimed. A nested one (subfolder up to depth 2)
   * only when the root has no marker of another ecosystem, so a Node/Python/.NET repository with a
   * Unity sample folder keeps its own adapter. A project explicitly set to the unity adapter gets the
   * subfolder handling regardless (discoverCapabilities and the gates search for the project).
   */
  async detect(workspace: string): Promise<boolean> {
    const root = unityProjectRoot(workspace);
    if (root === null) return false;
    return root === workspace || !hasOtherEcosystemMarker(workspace);
  }

  /** `unityDir` is the Unity project directory (resolved once per call by inspect()). */
  private paths(unityDir: string, artifactsDir: string | undefined) {
    const dir = artifactsDir ?? join(unityDir, "Logs", "aicrew");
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

  /** Editor command line; -projectPath is the Unity project dir, while commands run with cwd = workspace (repo root). */
  private cmd(exe: string, unityDir: string, args: string): string {
    return `${q(exe)} -batchmode ${args} -projectPath ${q(unityDir)}`;
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    return this.inspect(workspace, ctx).caps;
  }

  /** Scans the workspace once: Unity project dir, editor, build method and capabilities. */
  private inspect(workspace: string, ctx?: Partial<AdapterContext>): { caps: ProjectCapabilities; dir: string; editorPath: string | null; scripted: boolean } {
    const projects = findUnityProjects(workspace);
    const dir = projects[0] ?? workspace;
    const version = versionIn(dir);
    const loc = locateUnityEditor(version);
    const tests = testAssembliesIn(dir);
    const buildMethod = buildMethodIn(dir);
    const p = this.paths(dir, ctx?.artifactsDir);
    const notes: string[] = [];
    const blockers: string[] = [];
    const rel = relative(workspace, dir);
    if (rel) notes.push(`Unity project in subfolder ${rel}/ (commands run from the repository root with -projectPath ${rel}).`);
    if (projects.length > 1) notes.push(`Several Unity projects found (${projects.map((d) => relative(workspace, d) || ".").join(", ")}); using ${rel || "."}.`);
    if (version) notes.push(`Project editor version: ${version}`);
    if (loc.note) notes.push(loc.note);
    if (loc.blocker) {
      blockers.push(
        !version && !projects.length
          ? `${loc.blocker} (no Unity project with ProjectSettings/ProjectVersion.txt and Assets/ found in the workspace or its subfolders up to depth 2)`
          : rel && !version
            ? loc.blocker.replace("ProjectSettings/", `${rel}/ProjectSettings/`)
            : loc.blocker,
      );
    }
    if (!tests.editMode) notes.push("No EditMode test assembly found.");
    if (!tests.playMode) notes.push("No PlayMode test assembly found.");
    notes.push(buildMethod ? `Build via -executeMethod ${buildMethod}.` : "No editor build script (BuildPipeline.BuildPlayer) found; build gate = compile check.");
    if (existsSync(join(dir, "Temp", "UnityLockfile"))) notes.push(`${rel ? `${rel}/` : ""}Temp/UnityLockfile exists: the project may be open in another editor instance.`);

    const exe = loc.path ?? "<unity-editor>";
    const compile = this.cmd(exe, dir, `-quit -nographics -logFile ${q(p.compileLog)}`);
    const caps: ProjectCapabilities = {
      adapter: this.id,
      languages: ["csharp"],
      frameworks: ["unity"],
      commands: {
        install: null,
        build: buildMethod ? this.cmd(exe, dir, `-quit -nographics -executeMethod ${buildMethod} -logFile ${q(p.buildLog)}`) : compile,
        typecheck: compile,
        test: tests.editMode ? this.cmd(exe, dir, `-nographics -runTests -testPlatform EditMode -testResults ${q(p.editResults)} -logFile ${q(p.editLog)}`) : null,
        e2e: tests.playMode ? this.cmd(exe, dir, `-runTests -testPlatform PlayMode -testResults ${q(p.playResults)} -logFile ${q(p.playLog)}`) : null,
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
    return { caps, dir, editorPath: loc.path, scripted: Boolean(buildMethod) };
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
  private async runUnity(ctx: AdapterContext, editorPath: string | null, command: string, label: string, logFile: string, timeoutMs = unityTimeout(ctx, "compile"), crashIsEnvironment = true): Promise<CommandResult & { log: string }> {
    mkdirSync(ctx.artifactsDir, { recursive: true });
    rmSync(logFile, { force: true });
    const r = await runStep(this.unityContext(ctx, editorPath), command, label, timeoutMs);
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
    // Test runs pass false and apply the crash rule only after reading the results (a crash on quit after failing tests is a test failure).
    if (crashIsEnvironment && r.status === "failed" && isUnityEditorCrash(log, r.outcome)) return { ...classifyUnityEnvironment(r, label, log), log };
    return { ...r, log };
  }

  private preflight(ctx: AdapterContext): ReturnType<UnityAdapter["inspect"]> & { blocked: CommandResult | null } {
    const info = this.inspect(ctx.workspace, ctx);
    return { ...info, blocked: info.caps.blockers.length ? { status: "blocked", summary: info.caps.blockers.join("; ") } : null };
  }

  private async unityTests(ctx: AdapterContext, platform: "EditMode" | "PlayMode"): Promise<TestReport> {
    const label = `${platform} tests`;
    const override = platform === "EditMode" ? ctx.overrides?.test : ctx.overrides?.e2e;
    if (override) {
      const t = await runTests(this.unityContext(ctx, null), override, label, unityTimeout(ctx, "tests"));
      return (t.failed ?? 0) > 0 ? t : classifyUnityEnvironment(t, label); // reported failing tests reach the agent even after a crash
    }
    const { caps, dir, editorPath, blocked } = this.preflight(ctx);
    const command = platform === "EditMode" ? caps.commands.test : caps.commands.e2e;
    if (!command) return { status: "not_executed", summary: `no ${platform} test assembly found in this Unity project` };
    if (blocked) return blocked;
    const p = this.paths(dir, ctx.artifactsDir);
    const results = platform === "EditMode" ? p.editResults : p.playResults;
    const logFile = platform === "EditMode" ? p.editLog : p.playLog;
    rmSync(results, { force: true });
    const r = await this.runUnity(ctx, editorPath, command, label, logFile, unityTimeout(ctx, "tests"), false);
    if (r.status === "blocked") return r;
    const xml = readText(results);
    const parsed = xml ? parseTestCounts(xml) : null;
    if (r.status === "failed" && !/compilation errors/.test(r.summary) && isTestRunCrashEnvironment(r.log, r.outcome, parsed)) return classifyUnityEnvironment(r, label, r.log);
    if (!xml || !parsed) {
      return { ...r, status: "failed", summary: r.status === "failed" && /compilation errors/.test(r.summary) ? r.summary : `${label}: result file ${results} was not produced (exit ${r.outcome?.exitCode ?? "?"})` };
    }
    const counts = parsed;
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
    return withUnityRun("compile check", ctx.signal, () => this.typecheckNow(ctx));
  }

  private async typecheckNow(ctx: AdapterContext): Promise<ValidationReport> {
    if (ctx.overrides?.typecheck) return classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides.typecheck, "compile check", unityTimeout(ctx, "compile")), "compile check");
    const { caps, dir, editorPath, blocked } = this.preflight(ctx);
    if (blocked) return blocked;
    const r = await this.runUnity(ctx, editorPath, caps.commands.typecheck!, "compile check", this.paths(dir, ctx.artifactsDir).compileLog);
    const { log: _log, ...rest } = r;
    return rest;
  }

  async build(ctx: AdapterContext): Promise<CommandResult> {
    return withUnityRun("build", ctx.signal, () => this.buildNow(ctx));
  }

  private async buildNow(ctx: AdapterContext): Promise<CommandResult> {
    if (ctx.overrides?.build) return classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides.build, "build", unityTimeout(ctx, "build")), "build");
    const { caps, dir, editorPath, scripted, blocked } = this.preflight(ctx);
    if (blocked) return blocked;
    const p = this.paths(dir, ctx.artifactsDir);
    const r = await this.runUnity(ctx, editorPath, caps.commands.build!, scripted ? "build" : "build (compile check)", scripted ? p.buildLog : p.compileLog, unityTimeout(ctx, "build"));
    const { log: _log, ...rest } = r;
    if (!scripted && rest.status === "passed") rest.summary += " (no editor build script; player build not executed)";
    return rest;
  }

  async test(ctx: AdapterContext): Promise<TestReport> {
    const { log: _l, ...r } = (await withUnityRun("EditMode tests", ctx.signal, () => this.unityTests(ctx, "EditMode"))) as TestReport & { log?: string };
    return r;
  }

  async e2e(ctx: AdapterContext): Promise<TestReport> {
    const { log: _l, ...r } = (await withUnityRun("PlayMode tests", ctx.signal, () => this.unityTests(ctx, "PlayMode"))) as TestReport & { log?: string };
    return r;
  }

  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    // A project lint script may start the editor (analyzers): it is serialized like the other Unity runs.
    if (ctx.overrides?.lint) return withUnityRun("lint", ctx.signal, async () => classifyUnityEnvironment(await runStep(this.unityContext(ctx, null), ctx.overrides!.lint!, "lint"), "lint"));
    return { status: "not_applicable", summary: "no lint gate for Unity projects (compiler warnings are reported by the compile check)" };
  }

  async launchPreview(_ctx: AdapterContext): Promise<PreviewResult> {
    return { status: "not_applicable", url: null, summary: "Unity projects have no web preview; visual verification needs a player build or PlayMode capture", stop: async () => {}, logs: () => "" };
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out: ProjectArtifact[] = [];
    const dir = projectDir(ctx.workspace);
    const p = this.paths(dir, ctx.artifactsDir);
    for (const f of [p.editResults, p.playResults]) if (existsSync(f)) out.push({ kind: "report", name: f.split(/[\\/]/).pop()!, workerPath: f, uploaded: false, mimeType: "application/xml" });
    for (const f of [p.editLog, p.playLog, p.compileLog, p.buildLog]) if (existsSync(f)) out.push({ kind: "log", name: f.split(/[\\/]/).pop()!, workerPath: f, uploaded: false, mimeType: "text/plain" });
    for (const base of new Set([dir, ctx.workspace])) {
      const builds = join(base, "Builds");
      const name = relative(ctx.workspace, builds);
      if (existsSync(builds) && statSync(builds).isDirectory()) out.push({ kind: "build", name, workerPath: builds, uploaded: false });
    }
    return out;
  }

  qualityGates(): GateId[] {
    return ["requirements", "compilation", "build", "unit_tests", "e2e_tests", "code_review", "security", "documentation", "regression", "visual", "performance"];
  }
}

export default () => new UnityAdapter();
