/// <reference lib="dom" />
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
// Resolved through the worker package, which owns this dependency.
import playwright, { type Page } from "../../apps/worker/node_modules/playwright-core/index.js";
import { ensureConfigFile, loadConfig } from "@aicrew/shared";
import { startControlPlane } from "@aicrew/control-plane";
import { WorkerRuntime } from "@aicrew/worker";

/**
 * Records the README images into docs/images: `pnpm readme:images` (add `diagrams` for the diagrams only).
 * The studio runs in a temporary home on its own port with scripted agents (demo-provider.ts), so it
 * needs no AI subscription and never sees the projects of your own studio.
 */
const repoRoot = resolve(import.meta.dirname, "../..");
const out = join(repoRoot, "docs/images");
mkdirSync(out, { recursive: true });
const browser = await playwright.chromium.launch();

async function diagrams(): Promise<void> {
  const page = await browser.newPage({ viewport: { width: 1400, height: 800 }, deviceScaleFactor: 2 });
  await page.goto(pathToFileURL(join(import.meta.dirname, "diagrams.html")).href);
  for (const id of ["overview", "task-loop"]) await page.locator(`#${id}`).screenshot({ path: join(out, `${id}.png`) });
  await page.close();
}

async function screenshots(): Promise<void> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "aicrew-readme-")));
  process.env.STUDIO_HOME = join(home, ".aicrew");
  process.env.STUDIO_PORT = "4399";
  delete process.env.STUDIO_SERVER_URL;
  ensureConfigFile(process.env.STUDIO_HOME);
  const cfg = loadConfig({ home: process.env.STUDIO_HOME, repoRoot });
  const provider = pathToFileURL(join(import.meta.dirname, "demo-provider.ts")).href;
  Object.assign(cfg, { plugins: [`${provider}?claude-code`, `${provider}?codex`], maxConcurrentAgents: 3, projectsDir: join(home, "projects"), workerId: "my-laptop" });
  const cp = await startControlPlane(cfg, { logger: false, tickMs: 500 });
  const worker = new WorkerRuntime(cfg, (await import("pino")).default({ level: "silent" }));
  try {
    await worker.start();
    const api = async <T>(path: string, body?: unknown): Promise<T> => {
      const r = await fetch(`${cfg.serverUrl}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    };
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const shot = async (p: Page, name: string) => {
      await p.waitForTimeout(1500);
      // The temporary folder would only distract: show it as the home folder.
      await p.evaluate((dir) => {
        const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (w.nextNode()) w.currentNode.nodeValue = w.currentNode.nodeValue!.replaceAll(dir, "~");
      }, home);
      await p.screenshot({ path: join(out, `${name}.png`) });
      console.log(`saved ${name}.png`);
    };

    const name = "Taskboard";
    const assignment = "Create a responsive task board with sign-in, three columns (To do, In progress, Done), filtering and storage in the browser.";
    await page.setViewportSize({ width: 1440, height: 640 });
    await page.goto(`${cfg.serverUrl}/#token=${cfg.adminToken}`);
    await page.getByRole("button", { name: /new project/i }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").nth(0).fill(name);
    await dialog.getByRole("textbox").nth(1).fill(assignment);
    await shot(page, "new-project");
    await page.setViewportSize({ width: 1440, height: 900 });

    const { id } = await api<{ id: string }>("/api/projects", { name, assignment, settings: { providerPreferences: ["claude-code", "codex"], disabledProviders: ["opencode", "ollama"], maxParallelTasks: 3 } });
    type Bundle = { project: { status: string; blocker: string | null }; tasks: Array<{ key: string; status: string; blockedReason: string | null }>; executions: Array<{ status: string }> };
    const until = async (label: string, ok: (d: Bundle) => boolean): Promise<void> => {
      for (const end = Date.now() + 10 * 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
        const d = await api<Bundle>(`/api/projects/${id}`);
        if (ok(d)) return;
        if (d.project.status === "blocked") throw new Error(`blocked: ${d.project.blocker}`);
        const stuck = d.tasks.find((t) => t.status === "BLOCKED");
        if (stuck) throw new Error(`${stuck.key} is blocked: ${stuck.blockedReason}`);
      }
      throw new Error(`timeout: ${label} ${JSON.stringify((await api<Bundle>(`/api/projects/${id}`)).tasks.map((t) => [t.key, t.status]))}`);
    };
    const open = async (tab: string) => {
      await page.goto(`${cfg.serverUrl}/projects/${id}/${tab}`);
      await page.waitForLoadState("load");
    };
    await open("mission");
    await until("parallel work", (d) => d.executions.filter((e) => e.status === "running").length >= 3 && d.tasks.some((t) => t.key === "session-review1" && t.status === "COMPLETED"));
    await shot(page, "mission-control");
    await until("completion", (d) => d.project.status === "completed");
    await open("quality");
    await shot(page, "quality-center");
    // The finished app, as the studio photographed it in the last quality round.
    const { artifacts } = await api<{ artifacts: Array<{ id: string; name: string; createdAt: number }> }>(`/api/projects/${id}`);
    const image = async (file: string) => {
      const newest = artifacts.filter((a) => a.name === file).sort((a, b) => b.createdAt - a.createdAt)[0];
      const r = await fetch(`${cfg.serverUrl}/api/artifacts/${newest.id}?token=${cfg.adminToken}`);
      return `data:image/png;base64,${Buffer.from(await r.arrayBuffer()).toString("base64")}`;
    };
    const frame = "border-radius:14px;border:1px solid #2f4162;height:600px;object-fit:cover;object-position:top";
    await page.setContent(`<body style="margin:0;background:#070b13"><div id="r" style="display:flex;gap:32px;justify-content:center;padding:48px;width:1440px;box-sizing:border-box"><img style="${frame}" src="${await image("home-desktop.png")}"><img style="${frame}" src="${await image("home-mobile.png")}"></div>`);
    await page.locator("#r").screenshot({ path: join(out, "result.png") });
    console.log("saved result.png");
  } finally {
    await worker.stop();
    await cp.close();
    rmSync(home, { recursive: true, force: true });
  }
}

try {
  if (process.argv[2] !== "diagrams") await screenshots();
  else await diagrams();
} finally {
  await browser.close();
}
process.exit(0);
