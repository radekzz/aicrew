import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { hostname, totalmem } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expandHome, newToken } from "./util.ts";

export const StudioConfigFile = z.object({
  adminToken: z.string().min(16),
  workerToken: z.string().min(16),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().default(4317),
  serverUrl: z.string().optional(),
  workerId: z.string().optional(),
  maxConcurrentAgents: z.number().int().optional(),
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
  repoRoot: string;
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

export function loadConfig(opts: { home?: string; repoRoot?: string; allowMissing?: boolean } = {}): StudioConfig {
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
    repoRoot: opts.repoRoot ?? findRepoRoot(),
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
