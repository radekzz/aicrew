/// <reference lib="dom" />
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRef, GateResult } from "@aicrew/shared";

export interface VisualCheckResult {
  gates: GateResult[];
  screenshots: ArtifactRef[];
  consoleReport: string;
}

const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "desktop", width: 1440, height: 900 },
];

/** True when a Playwright-compatible Chromium (full or headless shell) is installed for the bundled playwright-core. */
export async function browserAvailable(): Promise<boolean> {
  try {
    const { chromium } = await import("playwright-core");
    const full = chromium.executablePath();
    if (existsSync(full)) return true;
    const m = full.match(/^(.*)[\\/]chromium-(\d+)[\\/]/);
    return Boolean(m && existsSync(join(m[1], `chromium_headless_shell-${m[2]}`)));
  } catch {
    return false;
  }
}

/**
 * Launches headless Chromium against a running preview: captures screenshots
 * at three viewports, collects console errors / page errors / failed
 * requests, performs basic accessibility checks and measures load timing.
 * Results are evidence for the visual, performance and e2e smoke gates.
 */
export async function runVisualChecks(url: string, outDir: string, onLog: (t: string) => void): Promise<VisualCheckResult> {
  mkdirSync(outDir, { recursive: true });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ headless: true });
  const screenshots: ArtifactRef[] = [];
  const consoleLines: string[] = [];
  const timings: Array<{ viewport: string; loadMs: number; domContentLoadedMs: number; transferKB: number }> = [];
  const a11y: string[] = [];
  let blank = false;
  try {
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await ctx.newPage();
      page.on("console", (m) => {
        if (m.type() === "error" || m.type() === "warning") consoleLines.push(`[${vp.name}] console.${m.type()}: ${m.text()}`);
      });
      page.on("pageerror", (e) => consoleLines.push(`[${vp.name}] pageerror: ${e.message}`));
      page.on("requestfailed", (r) => consoleLines.push(`[${vp.name}] request failed: ${r.url()} ${r.failure()?.errorText ?? ""}`));
      page.on("response", (r) => {
        if (r.status() >= 500) consoleLines.push(`[${vp.name}] HTTP ${r.status()} ${r.url()}`);
      });
      const started = Date.now();
      await page.goto(url, { waitUntil: "networkidle", timeout: 45_000 }).catch((e: Error) => consoleLines.push(`[${vp.name}] navigation: ${e.message}`));
      const loadMs = Date.now() - started;
      const nav = (await page
        .evaluate(() => {
          const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
          const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
          return {
            dcl: n ? n.domContentLoadedEventEnd - n.startTime : 0,
            transfer: res.reduce((s, r) => s + (r.transferSize || r.encodedBodySize || 0), 0) + (n?.transferSize ?? 0),
          };
        })
        .catch(() => ({ dcl: 0, transfer: 0 }))) as { dcl: number; transfer: number };
      timings.push({ viewport: vp.name, loadMs, domContentLoadedMs: Math.round(nav.dcl), transferKB: Math.round(nav.transfer / 1024) });
      const textLen = await page.evaluate(() => document.body?.innerText?.trim().length ?? 0).catch(() => 0);
      if (textLen === 0) blank = true;
      if (vp.name === "desktop") {
        const issues = (await page
          .evaluate(() => {
            const out: string[] = [];
            document.querySelectorAll("img:not([alt])").forEach(() => out.push("image without alt text"));
            document.querySelectorAll("input:not([type=hidden]), select, textarea").forEach((el) => {
              const id = el.getAttribute("id");
              const labelled = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || (id && document.querySelector(`label[for="${id}"]`)) || el.closest("label") || el.getAttribute("placeholder");
              if (!labelled) out.push(`form control without label (${el.tagName.toLowerCase()})`);
            });
            document.querySelectorAll("button").forEach((b) => {
              if (!b.textContent?.trim() && !b.getAttribute("aria-label") && !b.getAttribute("title")) out.push("button without accessible name");
            });
            if (!document.documentElement.getAttribute("lang")) out.push("<html> has no lang attribute");
            if (!document.title) out.push("document has no title");
            return out;
          })
          .catch(() => [])) as string[];
        a11y.push(...issues);
      }
      const overflow = (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2).catch(() => false)) as boolean;
      if (overflow) consoleLines.push(`[${vp.name}] layout: horizontal overflow (content wider than viewport)`);
      const file = join(outDir, `home-${vp.name}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch((e: Error) => consoleLines.push(`[${vp.name}] screenshot failed: ${e.message}`));
      try {
        screenshots.push({ kind: "screenshot", name: `home-${vp.name}.png`, workerPath: file, uploaded: false, sizeBytes: statSync(file).size, mimeType: "image/png", meta: { viewport: vp } });
      } catch {
        /* screenshot missing */
      }
      onLog(`visual: ${vp.name} captured (${loadMs} ms)`);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }

  const errors = consoleLines.filter((l) => /pageerror|console\.error|HTTP 5|navigation/.test(l));
  const a11yUnique = [...new Set(a11y)];
  const consoleReport = [
    consoleLines.length ? consoleLines.join("\n") : "no console errors or warnings",
    a11yUnique.length ? `\nAccessibility checks:\n${a11yUnique.map((x) => `- ${x}`).join("\n")}` : "\nAccessibility checks: no basic issues detected",
    `\nTimings: ${JSON.stringify(timings)}`,
  ].join("\n");
  const maxLoad = Math.max(...timings.map((t) => t.loadMs), 0);
  const maxKB = Math.max(...timings.map((t) => t.transferKB), 0);
  const gates: GateResult[] = [
    {
      gate: "visual",
      status: screenshots.length === 0 || blank || errors.length ? "failed" : "passed",
      summary:
        screenshots.length === 0
          ? "no screenshots could be captured"
          : blank
            ? "page rendered without visible content (blank screen)"
            : errors.length
              ? `${errors.length} runtime/console error(s): ${errors.slice(0, 3).join(" | ")}`
              : `${screenshots.length} screenshots captured at mobile/tablet/desktop; no runtime errors; ${a11yUnique.length} basic a11y issue(s)`,
      output: consoleReport,
      details: { a11y: a11yUnique, timings },
    },
    {
      gate: "performance",
      status: maxLoad <= 8000 && maxKB <= 8000 ? "passed" : "failed",
      summary: `initial load (dev preview, networkidle) max ${maxLoad} ms, transfer max ${maxKB} KB; budget 8000 ms / 8000 KB (dev server, unminified)`,
      details: { timings },
    },
  ];
  return { gates, screenshots, consoleReport };
}
