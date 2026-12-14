/**
 * Adapters whose tooling (game engines / DCC tools) cannot run inside the AI agent's OS sandbox:
 * they need writable preference, licence and cache folders outside the workspace. For these the
 * studio itself runs install/build/test/lint/e2e after every agent turn (outside the agent sandbox,
 * in its own command sandbox) and the agent must not try to start the tool.
 */
export const STUDIO_VERIFIED_ADAPTERS = ["unity", "unreal", "blender"] as const;

export function isStudioVerifiedAdapter(adapter: string | null | undefined): boolean {
  return Boolean(adapter) && (STUDIO_VERIFIED_ADAPTERS as readonly string[]).includes(adapter as string);
}

/**
 * Worker capability vocabulary (capability-based scheduling).
 *
 * Workers report only these tokens (apps/worker/src/detect.ts) plus the ids of
 * their available AI providers. Agents (architect, planner, dynamic roles) write
 * free text, so every requested capability is normalised to this vocabulary
 * before it is used for scheduling; anything that cannot be mapped is dropped
 * instead of making a task wait forever for a capability no worker can offer.
 */
export const WORKER_CAPABILITIES = [
  "android-emulator",
  "android-sdk",
  "blender",
  "docker",
  "dotnet",
  "git",
  "go",
  "ios-simulator",
  "java",
  "linux",
  "macos",
  "maestro",
  "nodejs",
  "playwright",
  "python",
  "rust",
  "typescript",
  "unity",
  "unreal",
  "windows",
  "windows-build",
  "xcode",
] as const;
export type WorkerCapability = (typeof WORKER_CAPABILITIES)[number];

const VOCAB = new Set<string>(WORKER_CAPABILITIES);

/** Common spellings of vocabulary tokens (keys are lower-case, single or two words). */
const ALIASES: Record<string, WorkerCapability> = {
  "unity-editor": "unity",
  "unity editor": "unity",
  "unity-hub": "unity",
  "unity hub": "unity",
  unity3d: "unity",
  "unreal-engine": "unreal",
  "unreal engine": "unreal",
  ue: "unreal",
  ue4: "unreal",
  ue5: "unreal",
  node: "nodejs",
  "node.js": "nodejs",
  "node-js": "nodejs",
  "node js": "nodejs",
  npm: "nodejs",
  pnpm: "nodejs",
  yarn: "nodejs",
  ts: "typescript",
  tsc: "typescript",
  ".net": "dotnet",
  "dotnet-sdk": "dotnet",
  "dotnet sdk": "dotnet",
  "net-sdk": "dotnet",
  "dot-net": "dotnet",
  android: "android-sdk",
  "android sdk": "android-sdk",
  adb: "android-sdk",
  "android emulator": "android-emulator",
  "ios-simulator": "ios-simulator",
  "ios simulator": "ios-simulator",
  simctl: "ios-simulator",
  xcodebuild: "xcode",
  pip: "python",
  python3: "python",
  jdk: "java",
  golang: "go",
  cargo: "rust",
  "docker-compose": "docker",
  chromium: "playwright",
  "headless-chrome": "playwright",
  "headless chrome": "playwright",
  mac: "macos",
  osx: "macos",
  "mac os": "macos",
  darwin: "macos",
};

function exact(token: string): WorkerCapability | null {
  if (VOCAB.has(token)) return token as WorkerCapability;
  return Object.hasOwn(ALIASES, token) ? ALIASES[token] : null;
}

function lookup(token: string): WorkerCapability | null {
  if (!token) return null;
  // Trailing version: "python3.12", "unity6", "unity@6000.3.29f1", "unity-6000.3.29f1", "node 20".
  const bare = token.replace(/[-@ ]?v?\d[\w.]*$/, "");
  return exact(token) ?? (bare && bare !== token ? exact(bare) : null);
}

/** Operating systems: a hard scheduling constraint, so only accepted as an exact token or alias. */
const OS_CAPABILITIES = new Set<WorkerCapability>(["linux", "macos", "windows", "windows-build"]);
/** Never derived from prose: OS tokens and short common English words ("Go to the Unity hub"). */
const NOT_FROM_PROSE = new Set<WorkerCapability>([...OS_CAPABILITIES, "go"]);
/** Alternatives or optional tools are not requirements ("Linux or macOS", "Docker (optional)"). */
const HEDGED = /\b(or|optional|optionally|either|preferred|recommended|if available|nice to have)\b/i;
const ZERO_WIDTH = /[​-‍﻿]/g;

/**
 * Maps one requested capability to a vocabulary token, or null when it cannot be
 * mapped. Accepted: an exact token (case-insensitive), a known alias, or prose that
 * clearly STARTS with a known tool ("Unity 6000.3 editor at ...", "Xcode 16 with ...").
 * Tool names later in a sentence are ignored on purpose ("Network access to
 * packages.unity.com" is not a Unity requirement). Hedged strings (alternatives,
 * optional tools) are dropped, and operating systems or short common words ("go")
 * are never derived from prose.
 */
export function normalizeCapability(raw: string): WorkerCapability | null {
  const s = String(raw ?? "").normalize("NFKC").replace(ZERO_WIDTH, "").trim().toLowerCase();
  if (!s || HEDGED.test(s)) return null;
  const direct = lookup(s) ?? lookup(s.replace(/[\s_]+/g, "-"));
  if (direct) return direct;
  const words = s.split(/[\s,:;()]+/).filter(Boolean);
  // "macOS/Linux", "iOS/Android": alternatives in the leading word. (Paths later in the text are fine.)
  if (words.length === 0 || words[0].includes("/") || words[0].length < 3) return null;
  const prose = lookup(`${words[0]} ${words[1] ?? ""}`.trim()) ?? lookup(words[0]);
  return prose && !NOT_FROM_PROSE.has(prose) ? prose : null;
}

/**
 * Normalises a list of requested capabilities; returns the mapped tokens (deduplicated) and the dropped inputs.
 * More than one operating system cannot be satisfied by one worker, so conflicting OS tokens are all dropped.
 */
export function normalizeCapabilities(requested: readonly unknown[] | null | undefined): { caps: WorkerCapability[]; dropped: string[] } {
  const mapped: Array<{ raw: string; cap: WorkerCapability }> = [];
  const dropped: string[] = [];
  for (const r of requested ?? []) {
    if (typeof r !== "string" || !r.trim()) continue;
    const c = normalizeCapability(r);
    if (c) mapped.push({ raw: r.trim(), cap: c });
    else dropped.push(r.trim());
  }
  const osCount = new Set(mapped.filter((m) => OS_CAPABILITIES.has(m.cap)).map((m) => (m.cap === "windows-build" ? "windows" : m.cap))).size;
  const caps: WorkerCapability[] = [];
  for (const m of mapped) {
    if (osCount > 1 && OS_CAPABILITIES.has(m.cap)) dropped.push(m.raw);
    else if (!caps.includes(m.cap)) caps.push(m.cap);
  }
  return { caps, dropped };
}
