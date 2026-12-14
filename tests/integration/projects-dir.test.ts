import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import { prepareRepository } from "@aicrew/git-manager";
import { ensureConfigFile, isInsidePathReal, loadConfig, pathsOverlap, misplacedStudioDirs, studioInstallRoot, studioReservedDirs, type LeasedTask } from "@aicrew/shared";
import { executeTask } from "@aicrew/agent-runtime";
import { startControlPlane } from "@aicrew/control-plane";
import { WorkerRuntime } from "@aicrew/worker";

/** Projects root: every new project gets its own folder <projectsDir>/<slug> holding its repository. */
const repoRoot = resolve(import.meta.dirname, "../..");
let dir: string;
let root: string;
let store: Store;
let orch: Orchestrator;
const input = (name: string, extra: Record<string, unknown> = {}) => ({ name, assignment: "Build a thing", autoStart: false, ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-pdir-"));
  root = join(dir, "projects");
  store = new Store(join(dir, "db.sqlite"));
  orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), projectsDir: () => root });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("projects root", () => {
  it("assigns <root>/<slug> and picks a free name when the folder is taken", () => {
    const a = orch.createProject(input("Žluťoučký Web"));
    expect(a.sourcePath).toBe(join(root, "zlutoucky-web"));
    expect(a.repoOrigin).toBe("new");
    // Same name again: the first project claimed the folder (even before it exists on disk).
    expect(orch.createProject(input("Žluťoučký Web")).sourcePath).toBe(join(root, "zlutoucky-web-2"));
    // A non-empty folder that belongs to nobody is not reused either.
    mkdirSync(join(root, "shop"), { recursive: true });
    writeFileSync(join(root, "shop", "x.txt"), "mine");
    expect(orch.createProject(input("Shop")).sourcePath).toBe(join(root, "shop-2"));
    // An empty existing folder is fine.
    mkdirSync(join(root, "blog"));
    expect(orch.createProject(input("Blog")).sourcePath).toBe(join(root, "blog"));
  });

  it("accepts an explicit absolute directory and rejects relative or non-empty ones", () => {
    expect(orch.createProject(input("X", { directory: join(dir, "elsewhere", "x") })).sourcePath).toBe(join(dir, "elsewhere", "x"));
    expect(() => orch.createProject(input("Y", { directory: "relative/y" }))).toThrow(/absolute/);
    mkdirSync(join(dir, "full"));
    writeFileSync(join(dir, "full", "a"), "a");
    expect(() => orch.createProject(input("Z", { directory: join(dir, "full") }))).toThrow(/not empty/);
  });

  it("keeps the legacy workspace layout without a projects root and for imports", () => {
    const legacy = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data") });
    expect(legacy.createProject(input("L")).sourcePath).toBeNull();
    const imported = orch.createProject(input("I", { localPath: "/some/existing" }));
    expect(imported.repoOrigin).toBe("imported");
    expect(imported.sourcePath).toBe("/some/existing");
  });

  it("bootstraps the repository in the assigned folder and refuses to init over foreign files", async () => {
    const target = join(root, "app");
    const l = await prepareRepository({ projectDir: join(dir, "ws", "p1"), origin: "new", sourcePath: target, projectName: "App" });
    expect(l.repoPath).toBe(target);
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(readFileSync(join(target, "README.md"), "utf8")).toContain("App");
    expect(l.integrationPath.startsWith(join(dir, "ws", "p1"))).toBe(true); // studio internals stay in the workspace
    // Idempotent re-run (bootstrap retry).
    expect((await prepareRepository({ projectDir: join(dir, "ws", "p1"), origin: "new", sourcePath: target, projectName: "App" })).repoPath).toBe(target);

    const foreign = join(root, "foreign");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "notes.txt"), "keep me");
    await expect(prepareRepository({ projectDir: join(dir, "ws", "p2"), origin: "new", sourcePath: foreign, projectName: "F" })).rejects.toThrow(/not empty/);
    expect(readFileSync(join(foreign, "notes.txt"), "utf8")).toBe("keep me");
  });

  it("settings API changes the root at runtime and persists it to config.json", async () => {
    const home = join(dir, "home");
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    process.env.STUDIO_PORT = String(port);
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot });
    mkdirSync(join(home, "x"), { recursive: true });
    const cp = await startControlPlane(cfg, { logger: false, dashboardDir: join(home, "x") });
    try {
      const base = `http://127.0.0.1:${port}`;
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const newRoot = join(dir, "my-projects");
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", body: JSON.stringify({ projectsDir: newRoot }) })).status).toBe(401);
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: "rel/path" }) })).status).toBe(400);
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: join(home, "inner") }) })).status).toBe(400);
      const ok = await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: newRoot }) });
      expect(ok.status).toBe(200);
      expect(existsSync(newRoot)).toBe(true);
      const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      expect(saved.projectsDir).toBe(newRoot);
      expect(saved.adminToken).toBe(cfg.adminToken); // tokens preserved
      const p = await (await fetch(`${base}/api/projects`, { method: "POST", headers: h, body: JSON.stringify(input("Runtime Root")) })).json();
      expect(p.sourcePath).toBe(join(newRoot, "runtime-root"));
    } finally {
      await cp.close();
      delete process.env.STUDIO_PORT;
    }
  });
});

describe("projects root hardening", () => {
  it("leases carry the projects root and other projects' folders as protected paths", () => {
    const a = orch.createProject(input("Alpha"));
    const b = orch.createProject(input("Beta"));
    const paths = (orch as unknown as { protectedPathsFor(id: string): string[] }).protectedPathsFor(a.id);
    expect(paths).toContain(root);
    expect(paths).toContain(b.sourcePath);
    expect(paths).not.toContain(a.sourcePath);
  });

  it("rejects ~user paths, studio folders, overlaps with other projects; ignores .DS_Store", () => {
    const o = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), projectsDir: () => root, reservedDirs: [join(dir, "home")] });
    expect(() => o.createProject(input("U", { directory: "~bob/x" }))).toThrow(/absolute/);
    expect(() => o.createProject(input("H", { directory: join(dir, "home", "p") }))).toThrow(/studio folder/);
    expect(() => o.createProject(input("H2", { directory: dir }))).toThrow(/studio folder/); // contains the studio home
    const a = o.createProject(input("Owner"));
    expect(() => o.createProject(input("Nested", { directory: join(a.sourcePath!, "sub") }))).toThrow(/another project/);
    mkdirSync(join(root, "finder"), { recursive: true });
    writeFileSync(join(root, "finder", ".DS_Store"), "x");
    expect(o.createProject(input("Finder")).sourcePath).toBe(join(root, "finder"));
  });

  it("server-only mode keeps new projects in the worker workspace unless a root is configured", async () => {
    const home = join(dir, "home2");
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    process.env.STUDIO_PORT = String(port);
    ensureConfigFile(home);
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "config.json"), "utf8")), customKey: 42 }));
    const cfg = loadConfig({ home, repoRoot });
    expect(cfg.projectsDirExplicit).toBe(false);
    mkdirSync(join(home, "x"), { recursive: true });
    const cp = await startControlPlane(cfg, { logger: false, dashboardDir: join(home, "x"), localWorker: false });
    try {
      const base = `http://127.0.0.1:${port}`;
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const health = await (await fetch(`${base}/api/health`)).json();
      expect(health.service).toBe("aicrew-studio");
      const p1 = await (await fetch(`${base}/api/projects`, { method: "POST", headers: h, body: JSON.stringify(input("Remote")) })).json();
      expect(p1.sourcePath).toBeNull();
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: join(cfg.workspacesDir, "x") }) })).status).toBe(400);
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: "~bob/p" }) })).status).toBe(400);
      const ok = await (await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: join(dir, "shared") }) })).json();
      expect(ok.active).toBe(true);
      const saved = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      expect(saved.customKey).toBe(42); // unknown keys survive the atomic rewrite
      const p2 = await (await fetch(`${base}/api/projects`, { method: "POST", headers: h, body: JSON.stringify(input("Remote")) })).json();
      expect(p2.sourcePath).toBe(join(dir, "shared", "remote"));
    } finally {
      await cp.close();
      delete process.env.STUDIO_PORT;
    }
  });
});

describe("studio installation folder is reserved", () => {
  const freePort = () =>
    new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });

  it("finds the installation root independent of the working directory", () => {
    expect(studioInstallRoot()).toBe(repoRoot);
    expect(studioInstallRoot(join(repoRoot, "packages", "shared", "src"))).toBe(repoRoot);
    ensureConfigFile(join(dir, "h0"));
    expect(loadConfig({ home: join(dir, "h0"), repoRoot }).installRoot).toBe(repoRoot);
    // Never an unrelated ancestor: a workspace without the studio package name, or a path through node_modules.
    const other = join(dir, "other-workspace");
    mkdirSync(join(other, "pkg"), { recursive: true });
    writeFileSync(join(other, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "sample-workspace" }));
    expect(() => studioInstallRoot(join(other, "pkg"))).toThrow(/Cannot locate/);
    expect(() => studioInstallRoot(join(repoRoot, "node_modules", "sample", "lib"))).toThrow(/Cannot locate/);
  });

  it.skipIf(!existsSync(repoRoot.toUpperCase()))("cannot be bypassed by letter case on a case-insensitive file system", () => {
    const other = join(repoRoot, "..", basename(repoRoot).toUpperCase(), "sample");
    expect(pathsOverlap(other, repoRoot)).toBe(true);
    expect(pathsOverlap(repoRoot.toUpperCase(), repoRoot)).toBe(true);
    // Folders that do not exist yet (e.g. a studio data folder before first start), written in another case.
    const future = join(dir, "Not-Yet", "Studio-Data");
    expect(existsSync(join(dir, "Not-Yet"))).toBe(false);
    expect(pathsOverlap(join(dir, "not-yet", "studio-data", "sample"), future)).toBe(true);
    expect(isInsidePathReal(join(dir, "NOT-YET", "STUDIO-DATA"), future)).toBe(true);
    expect(pathsOverlap(join(dir, "not-yet", "other"), future)).toBe(false);
    const o = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), projectsDir: () => root, reservedDirs: [repoRoot] });
    expect(() => o.createProject(input("Case import", { localPath: other }))).toThrow(/studio folder/);
    expect(() => o.createProject(input("Case new", { directory: other }))).toThrow(/studio folder/);
  });

  it("normalises an imported folder like a project folder (absolute or ~/ only)", () => {
    expect(() => orch.createProject(input("Rel", { localPath: "relative/sample" }))).toThrow(/absolute/);
    expect(() => orch.createProject(input("User", { localPath: "~someone/sample" }))).toThrow(/absolute/);
    expect(orch.createProject(input("Tilde", { localPath: "~/sample-import" })).sourcePath).toBe(join(homedir(), "sample-import"));
    expect(orch.createProject(input("Dots", { localPath: join(dir, "a", "..", "sample") })).sourcePath).toBe(join(dir, "sample"));
  });

  it("rejects imports, project folders and a projects root inside the installation folder", async () => {
    const home = join(dir, "home3");
    const port = await freePort();
    process.env.STUDIO_PORT = String(port);
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot }); // real installation root (this repository)
    expect(cfg.installRoot).toBe(repoRoot);
    cfg.projectsDir = join(dir, "projects-root"); // never the real ~/aicrew-projects
    mkdirSync(join(home, "x"), { recursive: true });
    const cp = await startControlPlane(cfg, { logger: false, dashboardDir: join(home, "x") });
    try {
      const base = `http://127.0.0.1:${port}`;
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const post = (body: unknown) => fetch(`${base}/api/projects`, { method: "POST", headers: h, body: JSON.stringify(body) });
      const inside = join(repoRoot, "sample");
      // Import of a folder inside (or containing) the installation folder.
      const imp = await post(input("Sample import", { localPath: inside }));
      expect(imp.status).toBe(400);
      expect((await imp.json()).error).toMatch(/studio folder/);
      expect((await post(input("Sample import 2", { localPath: join(repoRoot, "..") }))).status).toBe(400);
      expect((await post(input("Sample import 3", { localPath: join(home, "projects") }))).status).toBe(400); // studio data
      // New project folder inside the installation folder.
      const np = await post(input("Sample new", { directory: inside }));
      expect(np.status).toBe(400);
      expect((await np.json()).error).toMatch(/studio folder/);
      // Projects root inside the installation folder.
      const st = await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: inside }) });
      expect(st.status).toBe(400);
      expect((await st.json()).error).toMatch(/studio folder/);
      expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: h, body: JSON.stringify({ projectsDir: cfg.dataDir }) })).status).toBe(400);
      expect(existsSync(inside)).toBe(false); // nothing was created in the studio repository
      // A folder outside is still fine.
      expect((await post(input("Sample outside", { localPath: join(dir, "elsewhere") }))).status).toBe(201);
    } finally {
      await cp.close();
      delete process.env.STUDIO_PORT;
    }
  });

  it("never places a default project folder inside the installation folder", () => {
    const install = join(dir, "install");
    mkdirSync(install, { recursive: true });
    const o = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), projectsDir: () => join(install, "projects"), reservedDirs: [install] });
    expect(() => o.createProject(input("Sample"))).toThrow(/must not be inside the studio folder/);
    // A projects root that CONTAINS the installation folder is fine (e.g. ~/work holding the studio clone);
    // a slug whose folder would be the installation folder is skipped.
    const o2 = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), projectsDir: () => dir, reservedDirs: [install] });
    expect(o2.createProject(input("Sample")).sourcePath).toBe(join(dir, "sample"));
    expect(o2.createProject(input("Install")).sourcePath).toBe(join(dir, "install-2"));
  });

  it("refuses to start when studio data overlaps the installation folder or projects lie inside a studio folder", async () => {
    const install = join(dir, "install");
    const home = join(install, "home");
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot, installRoot: install });
    expect(misplacedStudioDirs(cfg).length).toBeGreaterThan(0);
    await expect(startControlPlane(cfg, { logger: false, listen: false })).rejects.toThrow(/Refusing to start.*outside the AICrew Studio installation folder/);

    const okHome = join(dir, "home4");
    ensureConfigFile(okHome);
    const ok = loadConfig({ home: okHome, repoRoot, installRoot: install });
    expect(misplacedStudioDirs(ok)).toEqual([]);
    await expect(startControlPlane({ ...ok, projectsDir: join(install, "projects") }, { logger: false, listen: false })).rejects.toThrow(/projectsDir/);
    await expect(startControlPlane({ ...ok, workspacesDir: join(install, "ws") }, { logger: false, listen: false })).rejects.toThrow(/workspacesDir/);
    await expect(startControlPlane({ ...ok, projectsDir: join(okHome, "projects") }, { logger: false, listen: false })).rejects.toThrow(/projectsDir .*inside the studio folder/);
    // Studio data that CONTAINS the installation folder is refused as well.
    await expect(startControlPlane({ ...ok, workspacesDir: dir }, { logger: false, listen: false })).rejects.toThrow(/workspacesDir/);
    expect(() => new WorkerRuntime({ ...ok, workspacesDir: join(install, "ws") })).toThrow(/Refusing to start/);
    expect(() => new WorkerRuntime({ ...ok, home: dir })).toThrow(/Refusing to start/);

    // A projects root that CONTAINS the installation folder is a legitimate setup: accepted at startup and by the API.
    const parent = join(dir, "work");
    const nested = join(parent, "studio");
    mkdirSync(nested, { recursive: true });
    const withParent = { ...ok, installRoot: nested, projectsDir: parent };
    expect(misplacedStudioDirs(withParent)).toEqual([]);
    const cp = await startControlPlane(withParent, { logger: false, listen: false, persistSettings: false });
    try {
      const h = { authorization: `Bearer ${ok.adminToken}`, "content-type": "application/json" };
      const patch = (projectsDir: string) => cp.app.inject({ method: "PATCH", url: "/api/settings", headers: h, payload: { projectsDir } });
      expect((await patch(join(nested, "projects"))).statusCode).toBe(400);
      expect((await patch(join(ok.workspacesDir, "projects"))).statusCode).toBe(400);
      expect((await patch(parent)).statusCode).toBe(200);
      const created = await cp.app.inject({ method: "POST", url: "/api/projects", headers: h, payload: input("Studio") });
      expect(created.statusCode).toBe(201);
      expect(created.json().sourcePath).toBe(join(parent, "studio-2")); // <root>/studio is the installation folder
    } finally {
      await cp.close();
    }
  });

  it("a worker refuses to bootstrap a project folder that overlaps its own studio folders", async () => {
    const install = join(dir, "install");
    const okHome = join(dir, "home5");
    ensureConfigFile(okHome);
    const wcfg = loadConfig({ home: okHome, repoRoot, installRoot: install });
    const lease = (sourcePath: string | null, repoPath: string | null = null) =>
      ({
        executionId: "e1",
        leaseToken: "t",
        leaseExpiresAt: Date.now() + 60_000,
        task: { id: "task1", key: "bootstrap", type: "bootstrap", title: "Bootstrap", description: "", role: null, attempt: 1, branch: null, baseBranch: null, input: {} },
        project: { id: "prj_sample", name: "Sample", repoPath, repoOrigin: "new", sourcePath, repositoryUrl: null, gitRemote: null, integrationBranch: "studio/integration", adapter: null, commands: {}, autonomy: {} as never },
        protectedPaths: [],
        agent: null,
      }) as unknown as LeasedTask;
    const deps = { providers: {} as never, adapters: {} as never, workspacesDir: wcfg.workspacesDir, reservedDirs: studioReservedDirs(wcfg), artifactsDir: join(dir, "art"), workerCapabilities: [], log: () => {}, signal: new AbortController().signal };
    for (const l of [lease(join(install, "sample")), lease(join(okHome, "sample")), lease(null, join(install, "sample"))]) {
      const r = await executeTask(l, deps);
      expect(r.status).toBe("failed");
      expect(r.failureClass).toBe("environment_failure");
      expect(r.error).toMatch(/Refusing to use project folder .* studio folder/);
    }
    expect(existsSync(join(install, "sample"))).toBe(false);
  });
});
