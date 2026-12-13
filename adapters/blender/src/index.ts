import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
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
import { isInside, type SandboxPolicy } from "@aicrew/security";
import type { GateId } from "@aicrew/shared";

export interface BlenderManifest {
  /** Python scripts (workspace relative) run in background mode for the build step. */
  scripts?: string[];
  /** Optional test script (defaults to tests/blender_test.py). */
  test?: string;
  /** Output directories collected as artifacts. */
  outputs?: string[];
}

const MANIFEST_LOCATIONS = ["studio.blender.json", join("blender", "studio.blender.json")];
const DEFAULT_TEST = join("tests", "blender_test.py");

export function blenderManifest(workspace: string): { path: string; manifest: BlenderManifest } | null {
  for (const rel of MANIFEST_LOCATIONS) {
    const p = join(workspace, rel);
    if (existsSync(p)) return { path: rel, manifest: readJson<BlenderManifest>(p) ?? {} };
  }
  return null;
}

function onPath(cmd: string): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** Locates the Blender binary: BLENDER_PATH, PATH, then default install locations. */
export function locateBlender(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.BLENDER_PATH && existsSync(env.BLENDER_PATH)) {
    const p = env.BLENDER_PATH;
    if (p.endsWith(".app")) return join(p, "Contents", "MacOS", "Blender");
    return p;
  }
  const fromPath = onPath("blender");
  if (fromPath) return fromPath;
  if (process.platform === "darwin") {
    const p = "/Applications/Blender.app/Contents/MacOS/Blender";
    return existsSync(p) ? p : null;
  }
  if (process.platform === "win32") {
    const base = "C:\\Program Files\\Blender Foundation";
    try {
      const dirs = readdirSync(base).filter((d) => /^Blender/.test(d)).sort().reverse();
      for (const d of dirs) if (existsSync(join(base, d, "blender.exe"))) return join(base, d, "blender.exe");
    } catch {
      /* not installed */
    }
    return null;
  }
  for (const p of ["/usr/bin/blender", "/usr/local/bin/blender", "/snap/bin/blender"]) if (existsSync(p)) return p;
  return null;
}

/** Parses Python unittest output ("Ran N tests" ... "OK" / "FAILED (failures=1, errors=2, skipped=1)"). */
export function parseUnittest(output: string): { total?: number; passed?: number; failed?: number; skipped?: number } {
  const ran = output.match(/Ran (\d+) tests? in/);
  if (!ran) return {};
  const total = Number(ran[1]);
  const fail = output.match(/FAILED \(([^)]*)\)/);
  let failed = 0;
  let skipped = 0;
  const sk = output.match(/OK \(skipped=(\d+)\)/);
  if (sk) skipped = Number(sk[1]);
  if (fail) {
    for (const m of fail[1].matchAll(/(failures|errors|skipped|unexpected successes)=(\d+)/g)) {
      if (m[1] === "skipped") skipped = Number(m[2]);
      else failed += Number(m[2]);
    }
  }
  return { total, failed, skipped, passed: Math.max(0, total - failed - skipped) };
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;

/**
 * Blender tool adapter: runs project Python scripts headless (`blender -b`)
 * for asset exports/validation and an optional Blender test script.
 */
export class BlenderAdapter extends CommandAdapter {
  id = "blender";
  name = "Blender";
  priority = 15;

  async detect(workspace: string): Promise<boolean> {
    if (blenderManifest(workspace)) return true;
    return findFiles(workspace, (r) => r.endsWith(".blend"), 3, 1).length > 0;
  }

  async discoverCapabilities(workspace: string, _ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const bin = locateBlender();
    const m = blenderManifest(workspace);
    const notes: string[] = [];
    const blockers: string[] = [];
    if (!bin) blockers.push("Blender is not installed (set BLENDER_PATH or put `blender` on PATH)");
    const scripts = (m?.manifest.scripts ?? []).filter((s) => typeof s === "string");
    const invalid = scripts.filter((s) => !isInside(workspace, s));
    if (invalid.length) blockers.push(`manifest scripts outside the workspace are not allowed: ${invalid.join(", ")}`);
    if (!m) notes.push("No studio.blender.json manifest; build has no scripts to run.");
    const testRel = m?.manifest.test && isInside(workspace, m.manifest.test) ? m.manifest.test : DEFAULT_TEST;
    const hasTests = existsSync(join(workspace, testRel));
    const exe = bin ?? "blender";
    const run = (script: string, exitCode: boolean) => `${q(exe)} -b --factory-startup${exitCode ? " --python-exit-code 1" : ""} --python ${q(script)}`;
    return {
      adapter: this.id,
      languages: ["python"],
      frameworks: ["blender"],
      commands: {
        install: null,
        // Script exceptions must fail the build, so --python-exit-code is always passed.
        build: scripts.length ? scripts.map((s) => run(s, true)).join(" && ") : null,
        test: hasTests ? run(testRel, true) : null,
        lint: null,
        typecheck: null,
        e2e: null,
        preview: null,
        previewUrl: null,
      },
      requiredWorkerCapabilities: ["blender"],
      gui: "none",
      hasTests,
      notes,
      blockers,
    };
  }

  private blenderContext(ctx: AdapterContext): AdapterContext {
    const h = homedir();
    const dirs =
      process.platform === "darwin"
        ? [join(h, "Library", "Application Support", "Blender")]
        : process.platform === "win32"
          ? [join(process.env.APPDATA ?? join(h, "AppData", "Roaming"), "Blender Foundation")]
          : [join(h, ".config", "blender")];
    const extra = dirs.filter((d) => process.platform === "darwin" || existsSync(d));
    const sandbox: SandboxPolicy = {
      ...ctx.sandbox,
      writablePaths: [...ctx.sandbox.writablePaths],
      extraWritable: [...(ctx.sandbox.extraWritable ?? []), ...extra, ctx.artifactsDir],
      readablePaths: [...(ctx.sandbox.readablePaths ?? []), ...extra, ctx.artifactsDir],
    };
    return { ...ctx, sandbox };
  }

  private async preflight(ctx: AdapterContext): Promise<{ caps: ProjectCapabilities; blocked: CommandResult | null }> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    return { caps, blocked: caps.blockers.length ? { status: "blocked", summary: caps.blockers.join("; ") } : null };
  }

  async installDependencies(_ctx: AdapterContext): Promise<CommandResult> {
    return { status: "not_applicable", summary: "Blender projects have no dependency install step" };
  }

  async build(ctx: AdapterContext): Promise<CommandResult> {
    if (ctx.overrides?.build) return runStep(this.blenderContext(ctx), ctx.overrides.build, "build");
    const { blocked } = await this.preflight(ctx);
    const scripts = blenderManifest(ctx.workspace)?.manifest.scripts ?? [];
    if (!scripts.length) return { status: "not_applicable", summary: "no build scripts listed in studio.blender.json" };
    if (blocked) return blocked;
    const missing = scripts.filter((s) => !existsSync(join(ctx.workspace, s)));
    if (missing.length) return { status: "failed", summary: `build scripts listed in the manifest do not exist: ${missing.join(", ")}` };
    mkdirSync(ctx.artifactsDir, { recursive: true });
    const exe = locateBlender() ?? "blender";
    const bctx = this.blenderContext(ctx);
    let last: CommandResult | null = null;
    for (const s of scripts) {
      last = await runStep(bctx, `${q(exe)} -b --factory-startup --python-exit-code 1 --python ${q(s)}`, `blender script ${s}`);
      if (last.status !== "passed") return last;
    }
    return { ...last!, summary: `ran ${scripts.length} Blender script(s) successfully` };
  }

  async test(ctx: AdapterContext): Promise<TestReport> {
    if (ctx.overrides?.test) return runStep(this.blenderContext(ctx), ctx.overrides.test, "blender tests");
    const { caps, blocked } = await this.preflight(ctx);
    if (!caps.commands.test) return { status: "not_executed", summary: `no Blender test script (${DEFAULT_TEST})` };
    if (blocked) return blocked;
    const r = await runStep(this.blenderContext(ctx), caps.commands.test, "blender tests");
    if (r.status === "blocked") return r;
    const counts = parseUnittest(r.outcome?.output ?? "");
    if (counts.total === 0) return { ...r, ...counts, status: "not_executed", summary: "blender tests: the runner found 0 tests" };
    const detail = counts.total !== undefined ? ` (${counts.passed}/${counts.total} passed${counts.failed ? `, ${counts.failed} failed` : ""})` : "";
    return { ...r, ...counts, summary: r.summary + detail };
  }

  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    if (ctx.overrides?.lint) return runStep(this.blenderContext(ctx), ctx.overrides.lint, "lint");
    return { status: "not_applicable", summary: "no lint gate for Blender projects" };
  }

  async launchPreview(_ctx: AdapterContext): Promise<PreviewResult> {
    return { status: "not_applicable", url: null, summary: "Blender projects have no preview server", stop: async () => {}, logs: () => "" };
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out: ProjectArtifact[] = [];
    const m = blenderManifest(ctx.workspace)?.manifest;
    const dirs = new Set([...(m?.outputs ?? []).filter((o) => isInside(ctx.workspace, o)), "exports", "renders", "build"]);
    for (const d of dirs) {
      const p = join(ctx.workspace, d);
      if (existsSync(p) && statSync(p).isDirectory()) out.push({ kind: "build", name: d, workerPath: p, uploaded: false });
    }
    return out;
  }

  qualityGates(): GateId[] {
    return ["requirements", "build", "unit_tests", "code_review", "security", "documentation", "regression"];
  }
}

export default () => new BlenderAdapter();
