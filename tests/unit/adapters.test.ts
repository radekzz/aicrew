import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classifyUnityEnvironment, createAdapterRegistry, isSharedCompilerServerFailure, isUnityEditorCrash, isTestRunCrashEnvironment, unityRunsQueued, withUnityRun, shellQuote, UNITY_TIMEOUTS, unityProjectRoot, unityProjectVersion, unityTimeout } from "@aicrew/adapters";
import { parseTestCounts, runTests, type AdapterContext, type AdapterRegistry, type ProjectAdapter } from "@aicrew/project-sdk";

const roots: string[] = [];

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "aicrew-adapter-"));
  roots.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    if (rel.endsWith("/")) mkdirSync(p, { recursive: true });
    else writeFileSync(p, content);
  }
  return dir;
}

function ctxFor(workspace: string, extra: Partial<AdapterContext> = {}): AdapterContext {
  return {
    workspace,
    sandbox: { writablePaths: [workspace], allowNetwork: false },
    artifactsDir: join(workspace, ".artifacts"),
    workerCapabilities: ["nodejs"],
    ...extra,
  };
}

let reg: AdapterRegistry;
const get = (id: string): ProjectAdapter => {
  const a = reg.get(id);
  if (!a) throw new Error(`adapter ${id} not registered`);
  return a;
};

beforeAll(async () => {
  reg = await createAdapterRegistry();
});

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("registry", () => {
  it("registers all built-in adapters with the expected priorities", () => {
    const prio = Object.fromEntries(reg.list().map((a) => [a.id, a.priority]));
    expect(prio).toEqual({ generic: 0, nodejs: 20, react: 30, "react-native": 40, python: 20, dotnet: 25, unity: 60, unreal: 60, blender: 15 });
  });

  it("falls back to generic for an empty workspace", async () => {
    const ws = fixture({ "README.md": "# hi" });
    expect((await reg.resolve(ws)).id).toBe("generic");
  });
});

describe("react-native adapter", () => {
  it("detects Expo with react-native-web and configures web preview/export, jest and maestro", async () => {
    const ws = fixture({
      "package.json": JSON.stringify({
        scripts: { test: "jest" },
        dependencies: { expo: "^52.0.0", "react-native": "0.76.0", "react-native-web": "^0.19.0", react: "18.3.1", "react-dom": "18.3.1" },
        devDependencies: { jest: "^29.0.0", typescript: "^5.0.0" },
      }),
      "tsconfig.json": "{}",
      ".maestro/login.yaml": "appId: x\n---\n- launchApp\n",
    });
    const a = get("react-native");
    expect(await a.detect(ws)).toBe(true);
    expect(await get("react").detect(ws)).toBe(false);
    expect((await reg.resolve(ws)).id).toBe("react-native");
    const caps = await a.discoverCapabilities(ws);
    expect(caps.gui).toBe("mobile");
    expect(caps.frameworks).toContain("expo");
    expect(caps.commands.preview).toBe("npx expo start --web");
    expect(caps.commands.build).toBe("npx expo export --platform web");
    expect(caps.commands.test).toBe("npm test");
    expect(caps.commands.e2e).toBe("maestro test .maestro");
    expect(caps.requiredWorkerCapabilities).toEqual(["nodejs"]);
    expect(caps.notes.join(" ")).toMatch(/ios-simulator.*android-emulator/);
    // Without the maestro capability e2e must not run (and never pass).
    const e2e = await a.e2e!(ctxFor(ws, { workerCapabilities: ["nodejs"] }));
    expect(e2e.status).toBe("not_executed");
  });

  it("bare React Native has no preview and no web build", async () => {
    const ws = fixture({ "package.json": JSON.stringify({ dependencies: { "react-native": "0.76.0", react: "18.3.1" } }) });
    const a = get("react-native");
    const caps = await a.discoverCapabilities(ws);
    expect(caps.commands.preview).toBeNull();
    expect(caps.commands.build).toBeNull();
    expect((await a.launchPreview(ctxFor(ws))).status).toBe("not_applicable");
    expect((await a.e2e!(ctxFor(ws))).status).toBe("not_executed");
    expect((await a.build(ctxFor(ws))).status).toBe("not_executed");
  });
});

describe("python adapter", () => {
  it("detects a requirements.txt Flask project with pytest", async () => {
    const ws = fixture({
      "requirements.txt": "flask>=3.0\npytest==8.3.0\n",
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
      "tests/test_app.py": "def test_ok():\n    assert True\n",
    });
    const a = get("python");
    expect(await a.detect(ws)).toBe(true);
    expect((await reg.resolve(ws)).id).toBe("python");
    const caps = await a.discoverCapabilities(ws);
    const bin = process.platform === "win32" ? ".venv\\Scripts\\" : ".venv/bin/";
    expect(caps.commands.install).toContain("-m venv .venv");
    expect(caps.commands.install).toContain(`${bin}pip install -r requirements.txt`);
    expect(caps.commands.test).toBe(`${bin}python -m pytest -q`);
    expect(caps.frameworks).toEqual(["flask"]);
    expect(caps.commands.preview).toContain("flask --app app:app run");
    expect(caps.gui).toBe("web");
    expect(caps.hasTests).toBe(true);
    expect(caps.requiredWorkerCapabilities).toEqual(["python"]);
  });

  it("installs pyproject projects with the dev extra and configures ruff", async () => {
    const ws = fixture({
      "pyproject.toml": '[project]\nname = "demo"\ndependencies = ["requests>=2"]\n\n[project.optional-dependencies]\ndev = ["pytest", "ruff"]\n\n[tool.ruff]\nline-length = 100\n',
      "src/demo/__init__.py": "",
    });
    const caps = await get("python").discoverCapabilities(ws);
    expect(caps.commands.install).toContain('install -e ".[dev]"');
    expect(caps.commands.lint).toMatch(/-m ruff check \.$/);
    expect(caps.commands.test).toMatch(/-m pytest -q$/);
    expect(caps.gui).toBe("none");
  });

  it("reports missing tests as not_executed", async () => {
    const ws = fixture({ "setup.py": "from setuptools import setup\nsetup(name='x')\n" });
    const a = get("python");
    const caps = await a.discoverCapabilities(ws);
    expect(caps.commands.test).toBeNull();
    expect((await a.test(ctxFor(ws))).status).toBe("not_executed");
  });
});

describe("dotnet adapter", () => {
  const csproj = (extra = "") => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>${extra}</Project>`;

  it("detects a solution with a test project", async () => {
    const ws = fixture({
      "App.sln": "Microsoft Visual Studio Solution File\n",
      "src/App/App.csproj": csproj(),
      "tests/App.Tests/App.Tests.csproj": csproj('<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.0.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>'),
    });
    const a = get("dotnet");
    expect(await a.detect(ws)).toBe(true);
    expect((await reg.resolve(ws)).id).toBe("dotnet");
    const caps = await a.discoverCapabilities(ws);
    expect(caps.commands.install).toBe("dotnet restore App.sln");
    expect(caps.commands.build).toBe("dotnet build App.sln --no-restore -nologo");
    expect(caps.commands.test).toBe("dotnet test App.sln --no-build -nologo");
    expect(caps.commands.lint).toBe("dotnet format App.sln --verify-no-changes");
    expect(caps.frameworks).toContain("xunit");
    expect(caps.hasTests).toBe(true);
    expect(caps.requiredWorkerCapabilities).toEqual(["dotnet"]);
  });

  it("has no test command without a test project", async () => {
    const ws = fixture({ "Tool.csproj": csproj() });
    const caps = await get("dotnet").discoverCapabilities(ws);
    expect(caps.commands.test).toBeNull();
    expect(caps.commands.build).toBe("dotnet build Tool.csproj --no-restore -nologo");
  });

  it("does not claim Unity projects", async () => {
    const ws = fixture({ "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.3.29f1\n", "Assets/": "", "Assembly-CSharp.csproj": csproj() });
    expect(await get("dotnet").detect(ws)).toBe(false);
    expect((await reg.resolve(ws)).id).toBe("unity");
  });
});

describe("unity adapter", () => {
  it("parses the project version, discovers tests and a build method; missing editor is a blocker", async () => {
    const ws = fixture({
      "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 1.2.3f1\nm_EditorVersionWithRevision: 1.2.3f1 (abc)\n",
      "Assets/Tests/Editor/EditTests.asmdef": JSON.stringify({ name: "EditTests", references: ["UnityEngine.TestRunner", "UnityEditor.TestRunner"], includePlatforms: ["Editor"] }),
      "Assets/Tests/Runtime/PlayTests.asmdef": JSON.stringify({ name: "PlayTests", references: ["UnityEngine.TestRunner"], includePlatforms: [] }),
      "Assets/Scripts/Editor/BuildScript.cs":
        "using UnityEditor;\nnamespace Studio.Build {\npublic static class BuildScript {\n  public static void BuildMac() {\n    BuildPipeline.BuildPlayer(new BuildPlayerOptions());\n  }\n}\n}\n",
    });
    const a = get("unity");
    expect(await a.detect(ws)).toBe(true);
    const caps = await a.discoverCapabilities(ws, { artifactsDir: join(ws, ".artifacts") });
    expect(caps.gui).toBe("game");
    expect(caps.requiredWorkerCapabilities).toEqual(["unity"]);
    expect(caps.hasTests).toBe(true);
    expect(caps.commands.test).toContain("-runTests -testPlatform EditMode");
    expect(caps.commands.test).toContain("editmode-results.xml");
    expect(caps.commands.e2e).toContain("-testPlatform PlayMode");
    expect(caps.commands.build).toContain("-executeMethod Studio.Build.BuildScript.BuildMac");
    expect(caps.blockers.join(" ")).toMatch(/Unity 1\.2\.3f1 is not installed/);
    // Every execution step must be blocked (never passed) without an editor.
    const ctx = ctxFor(ws, { workerCapabilities: ["unity"] });
    expect((await a.build(ctx)).status).toBe("blocked");
    expect((await a.test(ctx)).status).toBe("blocked");
    expect((await a.e2e!(ctx)).status).toBe("blocked");
    expect((await a.typecheck!(ctx)).status).toBe("blocked");
    expect(a.qualityGates!(caps)).not.toContain("lint");
  });

  it("reports missing test assemblies as not_executed and falls back to a compile check build", async () => {
    const ws = fixture({ "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 1.2.3f1\n", "Assets/Scripts/Player.cs": "public class Player {}\n" });
    const a = get("unity");
    const caps = await a.discoverCapabilities(ws);
    expect(caps.commands.test).toBeNull();
    expect(caps.commands.build).toContain("-quit -nographics");
    expect(caps.commands.build).not.toContain("-executeMethod");
    expect((await a.test(ctxFor(ws))).status).toBe("not_executed");
    expect((await a.e2e!(ctxFor(ws))).status).toBe("not_executed");
  });
});

describe("unity adapter in a repository subfolder", () => {
  const sub = (dir: string, version = "1.2.3f1") => ({
    [`${dir}/ProjectSettings/ProjectVersion.txt`]: `m_EditorVersion: ${version}\n`,
    [`${dir}/Assets/Scripts/Player.cs`]: "public class Player {}\n",
  });

  it("finds the Unity project in a subfolder, reads its version and points -projectPath at it", async () => {
    const ws = fixture({
      ...sub("unity-game"),
      "unity-game/Assets/Tests/Editor/EditTests.asmdef": JSON.stringify({ name: "EditTests", references: ["UnityEngine.TestRunner"], includePlatforms: ["Editor"] }),
      "unity-game/Assets/Editor/BuildScript.cs": "using UnityEditor;\npublic static class BuildScript {\n  public static void Build() {\n    BuildPipeline.BuildPlayer(new BuildPlayerOptions());\n  }\n}\n",
      "unity-game/tools/build.sh": "#!/bin/sh\n",
      "docs/README.md": "# docs\n",
      // Cached or vendored copies are never picked.
      ...sub("node_modules/pkg", "9.9.9f1"),
      ...sub(".cache/copy", "9.9.9f1"),
    });
    const dir = join(ws, "unity-game");
    expect(unityProjectRoot(ws)).toBe(dir);
    expect(unityProjectVersion(ws)).toBe("1.2.3f1");
    const a = get("unity");
    expect(await a.detect(ws)).toBe(true);
    expect((await reg.resolve(ws)).id).toBe("unity");
    const caps = await a.discoverCapabilities(ws, { artifactsDir: join(ws, ".artifacts") });
    expect(caps.commands.typecheck).toContain(`-projectPath ${shellQuote(dir)}`);
    expect(caps.commands.build).toContain("-executeMethod BuildScript.Build");
    expect(caps.commands.build).toContain(`-projectPath ${shellQuote(dir)}`);
    expect(caps.commands.test).toContain(`-projectPath ${shellQuote(dir)}`);
    expect(caps.notes.join(" ")).toMatch(/subfolder unity-game\//);
    expect(caps.notes.join(" ")).toContain("Project editor version: 1.2.3f1");
    expect(caps.blockers.join(" ")).toMatch(/Unity 1\.2\.3f1 is not installed/);
    expect(caps.blockers.join(" ")).not.toMatch(/has no m_EditorVersion/);
  });

  it("does not claim a repository of another ecosystem that only contains a Unity sample", async () => {
    const ws = fixture({ "package.json": JSON.stringify({ name: "lib", scripts: { test: "vitest run" } }), "src/index.ts": "export {};\n", ...sub("samples/unity-sample") });
    expect(unityProjectRoot(ws)).toBe(join(ws, "samples", "unity-sample"));
    expect(await get("unity").detect(ws)).toBe(false);
    expect((await reg.resolve(ws)).id).toBe("nodejs");
    // Explicitly on the unity adapter, the nested project is still used.
    const caps = await (await reg.resolve(ws, "unity")).discoverCapabilities(ws);
    expect(caps.commands.typecheck).toContain(`-projectPath ${shellQuote(join(ws, "samples", "unity-sample"))}`);
    for (const marker of ["pyproject.toml", "requirements.txt", "App.sln", "Tool.csproj", "Game.uproject", "go.mod", "Cargo.toml", "pubspec.yaml"]) {
      expect(await get("unity").detect(fixture({ [marker]: "", ...sub("samples/unity-sample") }))).toBe(false);
    }
  });

  it("claims a repository whose only project is a nested Unity project", async () => {
    const ws = fixture({ ...sub("unity-game"), "docs/design.md": "# design\n", "tools/build.sh": "#!/bin/sh\n", "README.md": "# game\n" });
    expect(await get("unity").detect(ws)).toBe(true);
    expect((await reg.resolve(ws)).id).toBe("unity");
  });

  it("skips dependency and build folders case-insensitively", () => {
    const ws = fixture({ ...sub("Build/copy"), ...sub("dist/copy"), ...sub("Pods/copy"), ...sub("Intermediate/copy"), ...sub("Logs/copy") });
    expect(unityProjectRoot(ws)).toBeNull();
  });

  it("quotes paths so shell metacharacters stay literal", async () => {
    expect(shellQuote("/a/b c", "darwin")).toBe("'/a/b c'");
    expect(shellQuote("/a/it's", "linux")).toBe("'/a/it'\\''s'");
    expect(shellQuote("C:\\Unity Projects\\Game", "win32")).toBe('"C:\\Unity Projects\\Game"');
    const ws = fixture(sub("my $HOME `id` game"));
    const dir = join(ws, "my $HOME `id` game");
    const caps = await get("unity").discoverCapabilities(ws);
    expect(caps.commands.typecheck).toContain(`-projectPath ${shellQuote(dir)}`);
    if (process.platform !== "win32") {
      // The shell must hand the folder name over unchanged.
      const { execFileSync } = await import("node:child_process");
      expect(execFileSync("/bin/sh", ["-c", `printf %s ${shellQuote(dir)}`], { encoding: "utf8" })).toBe(dir);
    }
  });

  it("picks one project deterministically when several exist", async () => {
    const ws = fixture({ ...sub("b-game", "2.0.0f1"), ...sub("projects/a-game", "3.0.0f1"), ...sub("a-game", "1.0.0f1") });
    expect(unityProjectRoot(ws)).toBe(join(ws, "a-game"));
    const caps = await get("unity").discoverCapabilities(ws);
    expect(caps.notes.join(" ")).toMatch(/Several Unity projects found \(a-game, b-game, projects[\\/]a-game\); using a-game/);
  });

  it("keeps a root project at the root and does not search deeper than two levels", async () => {
    const root = fixture({ ...sub("."), ...sub("nested") });
    expect(unityProjectRoot(root)).toBe(root);
    const caps = await get("unity").discoverCapabilities(root);
    expect(caps.commands.typecheck).toContain(`-projectPath ${shellQuote(root)}`);
    expect(caps.notes.join(" ")).not.toMatch(/subfolder/);
    const deep = fixture(sub("a/b/c"));
    expect(unityProjectRoot(deep)).toBeNull();
    expect(await get("unity").detect(deep)).toBe(false);
  });

  it("gives command overrides Unity-scale timeouts and runs them from the repository root", async () => {
    expect(unityTimeout({}, "build")).toBe(60 * 60_000);
    expect(unityTimeout({}, "compile")).toBe(UNITY_TIMEOUTS.compile);
    expect(unityTimeout({}, "tests")).toBe(90 * 60_000);
    expect(unityTimeout({ timeoutMs: 1000 }, "tests")).toBe(90 * 60_000);
    expect(unityTimeout({ timeoutMs: 3 * 60 * 60_000 }, "build")).toBe(3 * 60 * 60_000);

    const ws = fixture({ ...sub("unity-game"), "tools/ok.txt": "ok\n" });
    const wait = `node -e "setTimeout(()=>{}, 1500)"`;
    // A short generic ctx timeout must not abort Unity overrides (it did: "build failed (exit 128, timed out)").
    const ctx = ctxFor(ws, { timeoutMs: 300, overrides: { install: null, build: `${wait} && cat tools/ok.txt`, typecheck: wait, test: wait, e2e: null, lint: null, preview: null, previewUrl: null } });
    const a = get("unity");
    const build = await a.build(ctx);
    expect(build.status).toBe("passed");
    expect(build.outcome?.timedOut).toBe(false);
    expect((await a.typecheck!(ctx)).status).toBe("passed");
    const test = await a.test(ctx);
    expect(test.outcome?.timedOut).toBe(false);
    // runTests honours an explicit timeout (and stays compatible without one).
    const short = await runTests(ctxFor(ws), wait, "tests", 300);
    expect(short.status).toBe("failed");
    expect(short.outcome?.timedOut).toBe(true);
  }, 120_000); // several sandboxed 1.5 s commands: generous so a loaded machine does not fail it
});

describe("unreal adapter", () => {
  it("detects a .uproject and blocks every step when the engine is missing", async () => {
    const prev = process.env.UE_ROOT;
    delete process.env.UE_ROOT;
    try {
      const ws = fixture({ "Shooter.uproject": JSON.stringify({ FileVersion: 3, EngineAssociation: "9.9", Modules: [] }), "Source/Shooter/Shooter.cpp": "" });
      const a = get("unreal");
      expect(await a.detect(ws)).toBe(true);
      expect((await reg.resolve(ws)).id).toBe("unreal");
      const caps = await a.discoverCapabilities(ws);
      expect(caps.gui).toBe("game");
      expect(caps.requiredWorkerCapabilities).toEqual(["unreal"]);
      expect(caps.languages).toContain("cpp");
      expect(caps.commands.build).toContain("BuildCookRun");
      expect(caps.commands.test).toContain('-ExecCmds="Automation RunTests Project;Quit"');
      expect(caps.blockers.join(" ")).toMatch(/Unreal Engine 9\.9 not found/);
      const ctx = ctxFor(ws, { workerCapabilities: ["unreal"] });
      for (const r of [await a.installDependencies(ctx), await a.build(ctx), await a.test(ctx), await a.e2e!(ctx), await a.lint(ctx), await a.typecheck!(ctx)]) {
        expect(r.status).toBe("blocked");
      }
      expect((await a.launchPreview(ctx)).status).toBe("blocked");
    } finally {
      if (prev !== undefined) process.env.UE_ROOT = prev;
    }
  });
});

describe("blender adapter", () => {
  it("detects a manifest project and builds the script commands", async () => {
    const ws = fixture({
      "studio.blender.json": JSON.stringify({ scripts: ["blender/export.py"] }),
      "blender/export.py": "print('export')\n",
      "tests/blender_test.py": "import unittest\n",
    });
    const a = get("blender");
    expect(await a.detect(ws)).toBe(true);
    const caps = await a.discoverCapabilities(ws);
    expect(caps.requiredWorkerCapabilities).toEqual(["blender"]);
    expect(caps.commands.build).toMatch(/-b --factory-startup --python-exit-code 1 --python "blender\/export\.py"/);
    expect(caps.commands.test).toMatch(/--python "tests\/blender_test\.py"/);
    expect(caps.hasTests).toBe(true);
  });

  it("detects .blend files; no tests means not_executed, no scripts means no build", async () => {
    const ws = fixture({ "assets/hero.blend": "BLENDER-v300" });
    const a = get("blender");
    expect(await a.detect(ws)).toBe(true);
    expect((await reg.resolve(ws)).id).toBe("blender");
    expect((await a.test(ctxFor(ws))).status).toBe("not_executed");
    expect((await a.build(ctxFor(ws))).status).toBe("not_applicable");
  });

  it("rejects manifest scripts outside the workspace", async () => {
    const ws = fixture({ "studio.blender.json": JSON.stringify({ scripts: ["../evil.py"] }) });
    const caps = await get("blender").discoverCapabilities(ws);
    expect(caps.blockers.join(" ")).toMatch(/outside the workspace/);
  });
});

describe("parseTestCounts", () => {
  it("parses vitest", () => {
    expect(parseTestCounts(" Test Files  2 passed (2)\n      Tests  1 failed | 11 passed (12)\n")).toEqual({ failed: 1, passed: 11, skipped: 0, total: 12 });
  });
  it("parses jest", () => {
    expect(parseTestCounts("Tests:       1 failed, 2 skipped, 7 passed, 10 total\n")).toEqual({ failed: 1, skipped: 2, passed: 7, total: 10 });
  });
  it("parses pytest", () => {
    expect(parseTestCounts("..... \n5 passed, 1 skipped in 0.12s\n")).toEqual({ passed: 5, failed: 0, skipped: 1, total: 6 });
  });
  // Known bug in project-sdk parseTestCounts: the "passed-first" pytest regex also matches
  // pytest's real failure summary ("2 failed, 3 passed in ...") and drops the failures.
  // Remove `.fails` once the regex order in packages/project-sdk is fixed.
  it("parses pytest summaries that list failures first", () => {
    expect(parseTestCounts("2 failed, 3 passed in 1.02s")).toEqual({ failed: 2, passed: 3, total: 5 });
  });
  it("parses dotnet test", () => {
    expect(parseTestCounts("Passed!  - Failed:     0, Passed:     4, Skipped:     1, Total:     5, Duration: 12 ms - App.Tests.dll (net10.0)")).toEqual({ failed: 0, passed: 4, skipped: 1, total: 5 });
  });
  it("parses Unity NUnit XML", () => {
    const xml = '<?xml version="1.0"?>\n<test-run id="2" testcasecount="3" result="Failed(Child)" total="3" passed="2" failed="1" inconclusive="0" skipped="0" asserts="0" engine-version="3.5.0.0">';
    expect(parseTestCounts(xml)).toEqual({ total: 3, passed: 2, failed: 1, skipped: 0 });
  });
});

describe("Unity compiler-server failures", () => {
  it("only CS2011 on Bee response files is an environment failure, never a code error", () => {
    const cs2011 =
      "error CS2011: Chyba při otevírání souboru odpovědí /Users/x/.aicrew/workspaces/p/task-core/Library/Bee/artifacts/1900b0aP.dag/Game.Core.rsp\nerror CS1562: Outputs without source must have the /out option specified";
    expect(isSharedCompilerServerFailure(cs2011)).toBe(true);
    expect(isSharedCompilerServerFailure("error CS2011: Error opening response file C:\\p\\Library\\Bee\\artifacts\\x.dag\\A.rsp2")).toBe(true);
    expect(isSharedCompilerServerFailure("Assets/Scripts/Player.cs(12,5): error CS0103: The name 'foo' does not exist")).toBe(false);
    expect(isSharedCompilerServerFailure("error CS2011: Error opening response file /p/custom/build.rsp")).toBe(false);

    const failed = { status: "failed" as const, summary: "build failed", outcome: { command: "bash Tools/ci/build.sh", cwd: "/p", exitCode: 1, durationMs: 1, output: cs2011, timedOut: false, sandboxed: true } };
    const r = classifyUnityEnvironment(failed, "build");
    expect(r.status).toBe("blocked");
    expect(r.summary).toContain("transient environment failure");
    const codeError = { ...failed, outcome: { ...failed.outcome, output: "Assets/A.cs(1,1): error CS1002: ; expected" } };
    expect(classifyUnityEnvironment(codeError, "build").status).toBe("failed");
    expect(classifyUnityEnvironment({ ...failed, status: "passed" as const }, "build").status).toBe("passed");
  });

  it("an editor crash (native stack dump, no timeout, no compile error) is a transient environment failure", () => {
    const crashLog = [
      "Start importing Packages/com.unity.render-pipelines.core/Editor/X.urtshader using Guid(5a2a) (ScriptedImporter)",
      "Obtained 27 stack frames.",
      "#0  0x00000000000000 in (Unknown)",
      "#1  0x0000015edf79cc in Burst.Compiler.IL.Server.CompilerServer:RunTask",
    ].join("\n");
    const outcome = { command: "Unity -batchmode -quit", cwd: "/p", exitCode: 128, durationMs: 1, output: "", timedOut: false, sandboxed: true };
    expect(isUnityEditorCrash(crashLog, outcome)).toBe(true);
    expect(isUnityEditorCrash("Received signal SIGSEGV\nStack trace:", { exitCode: 139, timedOut: false })).toBe(true);
    const r = classifyUnityEnvironment({ status: "failed" as const, summary: "compile check failed (exit 128)", outcome }, "compile check", crashLog);
    expect(r.status).toBe("blocked");
    expect(r.summary).toContain("transient environment failure");
    expect(r.summary).toContain("Unity editor crashed");
    // Not a crash: a timeout, a successful exit, a compile error next to the stack dump, or no crash report at all.
    expect(isUnityEditorCrash(crashLog, { ...outcome, timedOut: true })).toBe(false);
    expect(isUnityEditorCrash(crashLog, { ...outcome, exitCode: 0 })).toBe(false);
    expect(isUnityEditorCrash(`Assets/A.cs(1,1): error CS1002: ; expected\n${crashLog}`, outcome)).toBe(false);
    expect(isUnityEditorCrash("Tests failed: 1\nNullReferenceException at Player.Update", outcome)).toBe(false);
    expect(classifyUnityEnvironment({ status: "failed" as const, summary: "x", outcome: { ...outcome, timedOut: true } }, "build", crashLog).status).toBe("failed");
  });

  it("a test run that crashed after reporting failing tests stays a test failure; without failing results it is an environment failure", () => {
    const crashLog = "Obtained 12 stack frames.\n#0  0x0 in (Unknown)";
    const outcome = { exitCode: 128, timedOut: false };
    expect(isTestRunCrashEnvironment(crashLog, outcome, { total: 566, failed: 1 })).toBe(false); // crash on quit after a failing test
    expect(isTestRunCrashEnvironment(crashLog, outcome, null)).toBe(true); // no results file
    expect(isTestRunCrashEnvironment(crashLog, outcome, { total: 0, failed: 0 })).toBe(true);
    expect(isTestRunCrashEnvironment(crashLog, outcome, { total: 566, failed: 0 })).toBe(true); // all green, then crashed
    expect(isTestRunCrashEnvironment("Tests failed", outcome, null)).toBe(false); // no crash report
  });
});

describe("one Unity run at a time", () => {
  const ok = { status: "passed" as const, summary: "ok" };
  it("runs wait for each other in FIFO order, a failing run releases the lock, a run cancelled while waiting never starts", async () => {
    const order: string[] = [];
    let finishFirst!: () => void;
    const first = withUnityRun("PlayMode tests", undefined, async () => {
      order.push("first:start");
      await new Promise<void>((r) => (finishFirst = r));
      order.push("first:end");
      return ok;
    });
    const second = withUnityRun("compile check", undefined, async () => {
      order.push("second:start");
      throw new Error("boom");
    });
    const ac = new AbortController();
    let cancelledRan = false;
    const cancelled = withUnityRun("build", ac.signal, async () => {
      cancelledRan = true;
      return ok;
    });
    const third = withUnityRun("EditMode tests", undefined, async () => {
      order.push("third:start");
      return ok;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["first:start"]); // nobody else started while the first run is going
    expect(unityRunsQueued()).toBe(3);
    ac.abort();
    const c = await cancelled;
    expect(c.status).toBe("failed");
    expect(c.summary).toContain("cancelled while waiting");
    expect(cancelledRan).toBe(false);
    expect(order).toEqual(["first:start"]); // the cancelled run did not let later runs skip the running one
    finishFirst();
    await expect(first).resolves.toEqual(ok);
    await expect(second).rejects.toThrow("boom");
    await expect(third).resolves.toEqual(ok);
    expect(order).toEqual(["first:start", "first:end", "second:start", "third:start"]);
    expect(unityRunsQueued()).toBe(0);
  });
});
