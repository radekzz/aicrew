import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import { prepareRepository } from "@aicrew/git-manager";
import { ensureConfigFile, loadConfig } from "@aicrew/shared";
import { startControlPlane } from "@aicrew/control-plane";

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
