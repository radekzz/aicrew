import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statfsSync } from "node:fs";
import { cpus, freemem, homedir, loadavg, platform, totalmem } from "node:os";
import { join } from "node:path";
import type { WorkerCapability, WorkerResources } from "@aicrew/shared";

function has(cmd: string, args = ["--version"]): boolean {
  try {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 10_000, shell: platform() === "win32" });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** Discovers the tools this worker can offer (capability-based scheduling; tokens from WORKER_CAPABILITIES). */
export async function detectCapabilities(): Promise<string[]> {
  const os = platform();
  const caps = new Set<WorkerCapability>(["git"]);
  caps.add(os === "darwin" ? "macos" : os === "win32" ? "windows" : "linux");
  if (os === "win32") caps.add("windows-build");
  caps.add("nodejs");
  caps.add("typescript");
  if (has("python3") || has("python")) caps.add("python");
  if (has("dotnet", ["--version"])) caps.add("dotnet");
  if (has("java", ["-version"])) caps.add("java");
  if (has("go", ["version"])) caps.add("go");
  if (has("cargo")) caps.add("rust");
  if (has("docker", ["version", "--format", "{{.Client.Version}}"])) caps.add("docker");
  if (os === "darwin" && has("xcodebuild", ["-version"])) {
    caps.add("xcode");
    if (has("xcrun", ["simctl", "help"])) caps.add("ios-simulator");
  }
  const androidHome = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), os === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  if (has("adb", ["version"]) || existsSync(join(androidHome, "platform-tools"))) caps.add("android-sdk");
  if (existsSync(join(androidHome, "emulator"))) caps.add("android-emulator");
  if (has("maestro", ["--version"])) caps.add("maestro");
  const unityDirs = [process.env.UNITY_PATH, "/Applications/Unity/Hub/Editor", "C:\\Program Files\\Unity\\Hub\\Editor", join(homedir(), "Unity/Hub/Editor")].filter(Boolean) as string[];
  if (unityDirs.some((d) => existsSync(d) && (d === process.env.UNITY_PATH || readdirSync(d).length > 0))) caps.add("unity");
  const ue = [process.env.UE_ROOT, "/Users/Shared/Epic Games", "C:\\Program Files\\Epic Games"].filter(Boolean) as string[];
  if (ue.some((d) => existsSync(d) && (d === process.env.UE_ROOT || readdirSync(d).some((x) => x.startsWith("UE_"))))) caps.add("unreal");
  if (process.env.BLENDER_PATH || has("blender") || existsSync("/Applications/Blender.app")) caps.add("blender");
  const { browserAvailable } = await import("@aicrew/agent-runtime");
  if (await browserAvailable()) caps.add("playwright");
  return [...caps].sort();
}

let lastCpu = cpus().map((c) => c.times);

function cpuPercent(): number {
  const now = cpus().map((c) => c.times);
  let idle = 0;
  let total = 0;
  now.forEach((t, i) => {
    const p = lastCpu[i] ?? t;
    const d = (k: keyof typeof t) => t[k] - p[k];
    idle += d("idle");
    total += d("user") + d("nice") + d("sys") + d("irq") + d("idle");
  });
  lastCpu = now;
  return total > 0 ? Math.round((1 - idle / total) * 100) : 0;
}

let batteryCache: { at: number; onBattery?: boolean; percent?: number } = { at: 0 };
function battery(): { onBattery?: boolean; percent?: number } {
  if (Date.now() - batteryCache.at < 60_000) return batteryCache;
  let res: { onBattery?: boolean; percent?: number } = {};
  if (platform() === "darwin") {
    const r = spawnSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 });
    if (r.status === 0) {
      const m = r.stdout.match(/(\d+)%/);
      res = { onBattery: /Battery Power/.test(r.stdout), percent: m ? Number(m[1]) : undefined };
    }
  } else if (platform() === "linux" && existsSync("/sys/class/power_supply/BAT0/capacity")) {
    const cap = spawnSync("cat", ["/sys/class/power_supply/BAT0/capacity", "/sys/class/power_supply/BAT0/status"], { encoding: "utf8" });
    const [pct, status] = cap.stdout.trim().split("\n");
    res = { percent: Number(pct), onBattery: /Discharging/i.test(status ?? "") };
  }
  batteryCache = { at: Date.now(), ...res };
  return res;
}

/** Available memory: on macOS free+inactive+purgeable+speculative pages (freemem() reports only truly free pages). */
function availableMemoryMB(): number {
  if (platform() === "darwin") {
    const r = spawnSync("vm_stat", [], { encoding: "utf8", timeout: 3000 });
    if (r.status === 0) {
      const page = Number(r.stdout.match(/page size of (\d+)/)?.[1] ?? 16384);
      const get = (k: string) => Number(r.stdout.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] ?? 0);
      const pages = get("Pages free") + get("Pages inactive") + get("Pages purgeable") + get("Pages speculative");
      if (pages > 0) return Math.round((pages * page) / 1024 / 1024);
    }
  }
  return Math.round(freemem() / 1024 / 1024);
}

export function sampleResources(workspacesDir: string): WorkerResources {
  let diskFreeGB: number | undefined;
  let diskTotalGB: number | undefined;
  try {
    const s = statfsSync(existsSync(workspacesDir) ? workspacesDir : homedir());
    diskFreeGB = Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10;
    diskTotalGB = Math.round(((s.blocks * s.bsize) / 1024 ** 3) * 10) / 10;
  } catch {
    /* unsupported */
  }
  const b = battery();
  return {
    cpuCount: cpus().length,
    loadAvg1: Math.round(loadavg()[0] * 100) / 100,
    cpuPercent: cpuPercent(),
    memoryTotalMB: Math.round(totalmem() / 1024 / 1024),
    memoryFreeMB: availableMemoryMB(),
    diskFreeGB,
    diskTotalGB,
    onBattery: b.onBattery,
    batteryPercent: b.percent,
    processRssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
  };
}
