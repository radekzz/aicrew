import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CommandAdapter, fileExists, findFiles, type AdapterContext, type CommandResult, type ProjectArtifact, type ProjectCapabilities, type TestReport, type ValidationReport } from "@aicrew/project-sdk";
import type { GateId } from "@aicrew/shared";

function onPath(cmd: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) if (existsSync(join(dir, cmd + ext))) return true;
  }
  return false;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

const isUnityProject = (ws: string) => fileExists(ws, "ProjectSettings", "ProjectVersion.txt");
const PROJECT_RE = /\.(csproj|fsproj|vbproj)$/;
const SOLUTION_RE = /\.(sln|slnx)$/;
const TEST_PROJECT_RE = /Microsoft\.NET\.Test\.Sdk|<IsTestProject>\s*true|"xunit|"nunit|"MSTest|Include="xunit|Include="NUnit|Include="MSTest|Sdk="MSTest\.Sdk/i;
const quote = (p: string) => (/[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);

/** .NET projects (C#, F#, VB): restore, build, test and format via the dotnet CLI. Unity projects are excluded. */
export class DotnetAdapter extends CommandAdapter {
  id = "dotnet";
  name = ".NET";
  priority = 25;

  async detect(workspace: string): Promise<boolean> {
    if (isUnityProject(workspace)) return false;
    return findFiles(workspace, (r) => SOLUTION_RE.test(r) || PROJECT_RE.test(r), 3, 1).length > 0;
  }

  async discoverCapabilities(workspace: string, _ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const notes: string[] = [];
    const blockers: string[] = [];
    const solutions = findFiles(workspace, (r) => SOLUTION_RE.test(r), 3, 20).sort((a, b) => a.split(/[\\/]/).length - b.split(/[\\/]/).length || a.localeCompare(b));
    const projects = findFiles(workspace, (r) => PROJECT_RE.test(r), 5, 100);

    // Pick the build target: a solution at the shallowest level, else a single project.
    let target: string | null = null;
    if (solutions.length) {
      target = solutions[0];
      if (solutions.length > 1) notes.push(`Several solutions found; using ${target}.`);
    } else if (projects.length === 1) {
      target = projects[0];
    } else if (projects.length > 1) {
      const rootProjects = projects.filter((p) => !/[\\/]/.test(p));
      target = rootProjects[0] ?? projects[0];
      notes.push(`No solution file and ${projects.length} projects; using ${target} (consider adding a .sln).`);
    }
    const t = target ? ` ${quote(target)}` : "";

    const contents = projects.map((p) => ({ path: p, text: readText(join(workspace, p)) }));
    const testProjects = contents.filter((c) => TEST_PROJECT_RE.test(c.text)).map((c) => c.path);
    const web = contents.find((c) => /Sdk="Microsoft\.NET\.Sdk\.(Web|BlazorWebAssembly|Razor)"/.test(c.text) && !testProjects.includes(c.path));
    const maui = contents.some((c) => /<UseMaui>\s*true/i.test(c.text));
    const desktop = contents.some((c) => /<Use(WPF|WindowsForms)>\s*true/i.test(c.text));

    const languages = new Set<string>();
    for (const p of projects) languages.add(p.endsWith(".fsproj") ? "fsharp" : p.endsWith(".vbproj") ? "vb" : "csharp");
    const frameworks: string[] = [];
    if (web) frameworks.push("aspnetcore");
    if (maui) frameworks.push("maui");
    if (desktop) frameworks.push("windows-desktop");
    for (const [re, name] of [[/xunit/i, "xunit"], [/nunit/i, "nunit"], [/mstest/i, "mstest"]] as const) {
      if (contents.some((c) => testProjects.includes(c.path) && re.test(c.text))) frameworks.push(name);
    }

    if (!onPath("dotnet")) blockers.push("dotnet SDK is not available on PATH");
    if (fileExists(workspace, "global.json")) notes.push("global.json pins the SDK version; the worker must have a matching SDK.");
    if (maui) notes.push("MAUI workloads/simulators are needed for full builds of mobile targets.");

    return {
      adapter: this.id,
      languages: [...languages],
      frameworks,
      packageManager: "nuget",
      commands: {
        install: `dotnet restore${t}`,
        build: `dotnet build${t} --no-restore -nologo`,
        test: testProjects.length ? `dotnet test${t} --no-build -nologo` : null,
        lint: `dotnet format${t} --verify-no-changes`,
        typecheck: null,
        e2e: null,
        preview: web ? `dotnet run --project ${quote(web.path)} --no-launch-profile --urls http://127.0.0.1:5080` : null,
        previewUrl: web ? "http://127.0.0.1:5080" : null,
      },
      requiredWorkerCapabilities: ["dotnet"],
      gui: web ? "web" : maui ? "mobile" : desktop ? "desktop" : "none",
      hasTests: testProjects.length > 0,
      notes,
      blockers,
    };
  }

  private async blocked(ctx: AdapterContext, key: "install" | "build" | "test" | "lint"): Promise<CommandResult | null> {
    if (ctx.overrides?.[key]) return null;
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    return caps.blockers.length ? { status: "blocked", summary: caps.blockers.join("; ") } : null;
  }

  async installDependencies(ctx: AdapterContext): Promise<CommandResult> {
    return (await this.blocked(ctx, "install")) ?? super.installDependencies(ctx);
  }
  async build(ctx: AdapterContext): Promise<CommandResult> {
    return (await this.blocked(ctx, "build")) ?? super.build(ctx);
  }
  async test(ctx: AdapterContext): Promise<TestReport> {
    return (await this.blocked(ctx, "test")) ?? super.test(ctx);
  }
  async lint(ctx: AdapterContext): Promise<ValidationReport> {
    const b = await this.blocked(ctx, "lint");
    if (b) return b;
    const r = await super.lint(ctx);
    if (r.status === "failed" && r.outcome && /WHITESPACE|IDE\d{4}|CS\d{4}|Formatted code file/i.test(r.outcome.output)) {
      return { ...r, summary: "dotnet format found formatting/style issues (run `dotnet format` to fix)" };
    }
    return r;
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out = await super.collectArtifacts(ctx);
    for (const rel of findFiles(ctx.workspace, (r) => /(^|[\\/])TestResults[\\/]/.test(r) && /\.(trx|xml)$/.test(r), 5, 20)) {
      const p = join(ctx.workspace, rel);
      if (existsSync(p) && statSync(p).isFile()) out.push({ kind: "report", name: rel, workerPath: p, uploaded: false });
    }
    return out;
  }

  qualityGates(caps: ProjectCapabilities): GateId[] {
    const web = caps.gui === "web";
    return ["requirements", "compilation", "build", "lint", "unit_tests", "integration_tests", ...(web ? (["e2e_tests"] as GateId[]) : []), "code_review", "security", "documentation", "regression", ...(caps.gui !== "none" ? (["visual"] as GateId[]) : []), "performance"];
  }
}

export default () => new DotnetAdapter();
