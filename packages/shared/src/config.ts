import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { hostname, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { expandHome, isInsidePathReal, newToken, pathsOverlap } from "./util.ts";
import { MAX_LIGHT_SLOTS } from "./schemas.ts";

export const StudioConfigFile = z.object({
  adminToken: z.string().min(16),
  workerToken: z.string().min(16),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().default(4317),
  serverUrl: z.string().optional(),
  workerId: z.string().optional(),
  maxConcurrentAgents: z.number().int().optional(),
  /** Light slots on top of maxConcurrentAgents for short structured tasks (input triage, replans); 0 disables. Default 1. */
  lightSlots: z.number().int().min(0).max(MAX_LIGHT_SLOTS).optional(),
  workspacesDir: z.string().optional(),
  /** Root folder where every new project gets its own sub-folder (the project's git repository). */
  projectsDir: z.string().optional(),
  tls: z.object({ cert: z.string(), key: z.string() }).optional(),
  /** Extra adapter/provider plugin modules (absolute paths or package names). */
  plugins: z.array(z.string()).default([]),
  /** Paid API providers are an optional extension and disabled by default. */
  allowPaidApiProviders: z.literal(false).default(false),
  ollama: z
    .object({ host: z.string().default("http://127.0.0.1:11434"), roleModels: z.record(z.string(), z.string()).default({}) })
    .default({ host: "http://127.0.0.1:11434", roleModels: {} }),
  /** Optional provider overrides for this installation (all empty = detected providers, their own default models). */
  providers: z
    .object({
      disabled: z.array(z.string()).default([]),
      order: z.array(z.string()).default([]),
      models: z.record(z.string(), z.string()).default({}),
    })
    .default({ disabled: [], order: [], models: {} }),
});
export type StudioConfigFile = z.infer<typeof StudioConfigFile>;

export interface StudioConfig extends StudioConfigFile {
  home: string;
  dbPath: string;
  dataDir: string;
  artifactsDir: string;
  logsDir: string;
  serverUrl: string;
  workerId: string;
  workspacesDir: string;
  projectsDir: string;
  /** projectsDir came from config.json or STUDIO_PROJECTS_DIR (not the built-in default). */
  projectsDirExplicit: boolean;
  maxConcurrentAgents: number;
  /** Extra slots for light tasks (see StudioConfigFile.lightSlots). */
  lightSlots: number;
  repoRoot: string;
  /** The AICrew Studio installation folder (its own git repository). Projects and studio data never live inside it. */
  installRoot: string;
}

export function studioHome(): string {
  return expandHome(process.env.STUDIO_HOME ?? "~/.aicrew");
}

export function configPath(home = studioHome()): string {
  return join(home, "config.json");
}

/** Creates the config file with fresh tokens if it does not exist. */
export function ensureConfigFile(home = studioHome()): { created: boolean; path: string } {
  mkdirSync(home, { recursive: true });
  const path = configPath(home);
  if (existsSync(path)) return { created: false, path };
  const cfg: StudioConfigFile = StudioConfigFile.parse({
    adminToken: newToken(),
    workerToken: newToken(),
  });
  writeFileSync(path, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* windows */
  }
  return { created: true, path };
}

export const DEFAULT_PROJECTS_DIR = "~/aicrew-projects";

/**
 * Updates selected keys of config.json, keeping everything else (tokens and unknown keys).
 * Atomic: written to a mode-600 temp file and renamed over the original.
 */
export function updateConfigFile(patch: Partial<StudioConfigFile>, home = studioHome()): StudioConfigFile {
  const path = configPath(home);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  // One level deep, so unknown nested keys (e.g. inside `ollama` or `providers`) are kept.
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const merged: Record<string, unknown> = { ...raw };
  for (const [k, v] of Object.entries(patch)) merged[k] = isObj(v) && isObj(raw[k]) ? { ...raw[k], ...v } : v;
  const parsed = StudioConfigFile.parse(merged); // validates; the raw merge is what gets written
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* windows */
  }
  renameSync(tmp, path);
  return parsed;
}

function defaultConcurrency(): number {
  // Conservative defaults (spec 17): 16 GB machines run 2 concurrent agents.
  const gb = Math.round(totalmem() / 1024 ** 3);
  if (gb <= 8) return 1;
  if (gb <= 16) return 2;
  if (gb <= 32) return 3;
  return 4;
}

/** Default number of light slots per worker (input triage and replans never wait behind long builds). */
export const DEFAULT_LIGHT_SLOTS = 1;

function lightSlotsFrom(env: string | undefined, file: number | undefined): number {
  const n = env !== undefined && env.trim() !== "" ? Number(env) : (file ?? DEFAULT_LIGHT_SLOTS);
  return Number.isInteger(n) ? Math.min(MAX_LIGHT_SLOTS, Math.max(0, n)) : DEFAULT_LIGHT_SLOTS;
}

export function loadConfig(opts: { home?: string; repoRoot?: string; installRoot?: string; allowMissing?: boolean } = {}): StudioConfig {
  const home = opts.home ?? studioHome();
  const path = configPath(home);
  let file: StudioConfigFile;
  if (existsSync(path)) {
    file = StudioConfigFile.parse(JSON.parse(readFileSync(path, "utf8")));
  } else if (opts.allowMissing) {
    ensureConfigFile(home);
    file = StudioConfigFile.parse(JSON.parse(readFileSync(path, "utf8")));
  } else {
    throw new Error(`Studio is not set up: ${path} missing. Run \`pnpm run setup\` first.`);
  }
  const env = process.env;
  const host = env.STUDIO_HOST ?? file.host;
  const port = Number(env.STUDIO_PORT ?? file.port);
  const tlsCert = env.STUDIO_TLS_CERT;
  const tlsKey = env.STUDIO_TLS_KEY;
  const scheme = (tlsCert && tlsKey) || file.tls ? "https" : "http";
  const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    ...file,
    adminToken: env.STUDIO_ADMIN_TOKEN ?? file.adminToken,
    workerToken: env.STUDIO_WORKER_TOKEN ?? file.workerToken,
    host,
    port,
    tls: tlsCert && tlsKey ? { cert: tlsCert, key: tlsKey } : file.tls,
    home,
    dbPath: join(home, "studio.db"),
    dataDir: join(home, "projects"),
    artifactsDir: join(home, "artifacts"),
    logsDir: join(home, "logs"),
    serverUrl: env.STUDIO_SERVER_URL ?? file.serverUrl ?? `${scheme}://${localHost}:${port}`,
    workerId: env.STUDIO_WORKER_ID ?? file.workerId ?? hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "-"),
    workspacesDir: expandHome(env.STUDIO_WORKSPACES_DIR ?? file.workspacesDir ?? join(home, "workspaces")),
    projectsDir: expandHome(env.STUDIO_PROJECTS_DIR ?? file.projectsDir ?? DEFAULT_PROJECTS_DIR),
    projectsDirExplicit: Boolean(env.STUDIO_PROJECTS_DIR ?? file.projectsDir),
    maxConcurrentAgents: Number(env.STUDIO_MAX_CONCURRENT ?? file.maxConcurrentAgents ?? defaultConcurrency()),
    lightSlots: lightSlotsFrom(env.STUDIO_LIGHT_SLOTS, file.lightSlots),
    repoRoot: opts.repoRoot ?? findRepoRoot(),
    installRoot: resolve(opts.installRoot ?? studioInstallRoot()),
    ollama: { ...file.ollama, host: env.OLLAMA_HOST ?? file.ollama.host },
  };
}

/** Locates the studio repository root (where agents/ and skills/ live). */
export function findRepoRoot(start = import.meta.dirname): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) && existsSync(join(dir, "agents"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

/** Root package name of the studio repository (package.json "name"). */
export const STUDIO_PACKAGE_NAME = "aicrew-studio";

function isStudioRoot(dir: string): boolean {
  if (!existsSync(join(dir, "pnpm-workspace.yaml"))) return false;
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name === STUDIO_PACKAGE_NAME;
  } catch {
    return false;
  }
}

/**
 * The studio installation folder: the nearest ancestor of `start` (default: this module) that holds
 * pnpm-workspace.yaml and a package.json named "aicrew-studio" (independent of the working directory and
 * of STUDIO_* settings). The walk never passes through node_modules and never settles on an unrelated
 * ancestor: when no marked folder is found, it throws.
 */
export function studioInstallRoot(start = import.meta.dirname): string {
  let dir = resolve(start);
  for (;;) {
    if (isStudioRoot(dir)) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir || basename(parent) === "node_modules" || basename(dir) === "node_modules") break;
    dir = parent;
  }
  const fallback = resolve(import.meta.dirname, "../../.."); // packages/shared/src -> installation root
  if (resolve(start) === resolve(import.meta.dirname) && isStudioRoot(fallback)) return fallback;
  throw new Error(`Cannot locate the AICrew Studio installation folder from ${start} (no pnpm-workspace.yaml with package "${STUDIO_PACKAGE_NAME}").`);
}

/** Folders no project may be inside of or contain: the installation itself and the studio's runtime data. */
export function studioReservedDirs(cfg: Pick<StudioConfig, "installRoot" | "home" | "workspacesDir" | "dataDir" | "artifactsDir">): string[] {
  return [cfg.installRoot, cfg.home, cfg.workspacesDir, cfg.dataDir, cfg.artifactsDir].filter(Boolean).map((d) => resolve(d));
}

/**
 * Misplaced studio folders. Home, workspaces, data and artifacts must neither be inside the installation
 * folder nor contain it. The projects root must not be inside the installation folder or any studio data
 * folder; it MAY contain them (e.g. ~/work holding both the studio clone and the projects), because each
 * project folder in it is checked on its own.
 */
export function misplacedStudioDirs(cfg: Pick<StudioConfig, "installRoot" | "home" | "workspacesDir" | "dataDir" | "artifactsDir" | "projectsDir">): string[] {
  const dirs: Array<[string, string]> = [
    ["STUDIO_HOME (home)", cfg.home],
    ["workspacesDir", cfg.workspacesDir],
    ["dataDir", cfg.dataDir],
    ["artifactsDir", cfg.artifactsDir],
  ];
  const bad = dirs.filter(([, d]) => d && pathsOverlap(d, cfg.installRoot)).map(([name, d]) => `${name} = ${resolve(d)} (overlaps the installation folder)`);
  const r = cfg.projectsDir ? studioReservedDirs(cfg).find((d) => isInsidePathReal(cfg.projectsDir, d)) : undefined;
  if (r) bad.push(`projectsDir = ${resolve(cfg.projectsDir)} (inside the studio folder ${r})`);
  return bad;
}

/** Refuses a configuration that would put studio data or projects inside the studio installation folder. */
export function assertStudioDirsOutsideInstall(cfg: Parameters<typeof misplacedStudioDirs>[0]): void {
  const bad = misplacedStudioDirs(cfg);
  if (!bad.length) return;
  throw new Error(
    `Refusing to start: studio data and projects must live outside the AICrew Studio installation folder ${resolve(cfg.installRoot)} ` +
      `(studio data neither inside it nor containing it; the projects folder not inside it or the studio data), but ${bad.join(", ")}. Point STUDIO_HOME, STUDIO_WORKSPACES_DIR, STUDIO_PROJECTS_DIR (or config.json) to a folder outside it.`,
  );
}
