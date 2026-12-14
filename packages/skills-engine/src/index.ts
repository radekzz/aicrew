import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { AgentDefinition, sha1 } from "@aicrew/shared";

export interface Skill {
  name: string;
  description: string;
  version: string;
  /** Lower-case keywords; any match in the project context selects the skill. */
  triggers: string[];
  /** Adapter ids this skill always applies to. */
  adapters: string[];
  /** Roles this skill is relevant for (empty = all). */
  roles: string[];
  body: string;
  path: string;
  hash: string;
  /** Additional files (templates, validation scripts) shipped with the skill. */
  files: string[];
}

export function parseFrontMatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: text };
  return { data: (parseYaml(m[1]) as Record<string, unknown>) ?? {}, body: m[2] };
}

/** Serialises YAML front matter + Markdown body (inverse of parseFrontMatter). */
export function renderFrontMatter(data: Record<string, unknown>, body: string): string {
  return `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n\n${body.trim()}\n`;
}

/** Ids of user-defined roles and skills: also their file/folder names, so no path characters. */
export const CATALOG_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ShortList = z.array(z.string().trim().min(1).max(80)).max(50);

/** A skill as edited in the dashboard (stored as $STUDIO_HOME/catalog/skills/<name>/SKILL.md). */
export const SkillInput = z
  .object({
    description: z.string().max(500).default(""),
    version: z.string().trim().min(1).max(20).default("1"),
    triggers: ShortList.default([]),
    adapters: ShortList.default([]),
    roles: ShortList.default([]),
    body: z.string().trim().min(1, "the skill needs instructions").max(64_000),
  })
  .strict();
export type SkillInput = z.infer<typeof SkillInput>;

function walkMarkdown(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walkMarkdown(p));
    else if (e.endsWith(".md") && e !== "README.md") out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Agent definitions
// ---------------------------------------------------------------------------

/**
 * Loads agent role definitions from agents/<category>/*.md. The YAML front
 * matter holds structured fields, the Markdown body becomes the system
 * instructions. New roles require no code changes.
 */
export function loadAgentDefinitions(agentsDir: string): { agents: Map<string, AgentDefinition>; errors: string[] } {
  const agents = new Map<string, AgentDefinition>();
  const errors: string[] = [];
  for (const file of walkMarkdown(agentsDir)) {
    try {
      const { data, body } = parseFrontMatter(readFileSync(file, "utf8"));
      const category = basename(join(file, ".."));
      const def = AgentDefinition.parse({
        id: data.id ?? basename(file, ".md"),
        category: ["management", "engineering", "quality"].includes(category) ? category : "custom",
        ...data,
        instructions: body.trim(),
      });
      agents.set(def.id, def);
    } catch (e) {
      errors.push(`${relative(agentsDir, file)}: ${(e as Error).message}`);
    }
  }
  return { agents, errors };
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export function loadSkills(skillsDir: string): { skills: Map<string, Skill>; errors: string[] } {
  const skills = new Map<string, Skill>();
  const errors: string[] = [];
  if (!existsSync(skillsDir)) return { skills, errors };
  for (const name of readdirSync(skillsDir)) {
    const dir = join(skillsDir, name);
    const file = join(dir, "SKILL.md");
    if (!statSync(dir).isDirectory() || !existsSync(file)) continue;
    try {
      const raw = readFileSync(file, "utf8");
      const { data, body } = parseFrontMatter(raw);
      const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : []);
      skills.set(String(data.name ?? name), {
        name: String(data.name ?? name),
        description: String(data.description ?? ""),
        version: String(data.version ?? "1"),
        triggers: list(data.triggers),
        adapters: list(data.adapters),
        roles: list(data.roles),
        body: body.trim(),
        path: dir,
        hash: sha1(raw).slice(0, 10),
        files: readdirSync(dir).filter((f) => f !== "SKILL.md"),
      });
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  return { skills, errors };
}

/**
 * Automatic skill selection: explicit requests win, then adapter matches,
 * then keyword triggers found in the project/task context. Returns skills
 * ordered by relevance.
 */
export interface WorkflowProfile {
  id: string;
  name: string;
  description: string;
  /** Partial ProjectSettings applied as defaults (user settings win). */
  settings: Record<string, unknown>;
  body: string;
  path: string;
}

/**
 * Workflow profiles (`workflows/<id>.md`): YAML front matter with default
 * project settings (autonomy limits, parallelism, provider preferences,
 * optional gates) plus a Markdown description of the workflow. The phase
 * state machine itself is fixed in the engine; profiles tune it without code.
 */
export function loadWorkflows(dir: string): { workflows: Map<string, WorkflowProfile>; errors: string[] } {
  const workflows = new Map<string, WorkflowProfile>();
  const errors: string[] = [];
  if (!existsSync(dir)) return { workflows, errors };
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md")) {
    try {
      const { data, body } = parseFrontMatter(readFileSync(join(dir, file), "utf8"));
      const id = String(data.id ?? file.replace(/\.md$/, ""));
      const settings = data.settings && typeof data.settings === "object" ? (data.settings as Record<string, unknown>) : {};
      workflows.set(id, { id, name: String(data.name ?? id), description: String(data.description ?? ""), settings, body: body.trim(), path: join(dir, file) });
    } catch (e) {
      errors.push(`workflow ${file}: ${(e as Error).message}`);
    }
  }
  return { workflows, errors };
}

export function selectSkills(
  all: Map<string, Skill>,
  opts: { context: string; adapter?: string | null; role?: string | null; requested?: string[]; limit?: number },
): Skill[] {
  const ctx = opts.context.toLowerCase();
  const scored: Array<{ s: Skill; score: number }> = [];
  for (const s of all.values()) {
    if (s.roles.length && opts.role && !s.roles.includes(opts.role.toLowerCase())) continue;
    let score = 0;
    if (opts.requested?.map((r) => r.toLowerCase()).includes(s.name.toLowerCase())) score += 100;
    if (opts.adapter && s.adapters.includes(opts.adapter.toLowerCase())) score += 50;
    for (const t of s.triggers) {
      const re = new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
      if (re.test(ctx)) score += 10;
    }
    if (score > 0) scored.push({ s, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit ?? 5)
    .map((x) => x.s);
}

/** Project-provided agent instructions (AGENTS.md / CLAUDE.md) - treated as untrusted context. */
export function readProjectInstructions(workspace: string, maxChars = 8000): string | null {
  for (const f of ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md"]) {
    const p = join(workspace, f);
    if (existsSync(p)) return readFileSync(p, "utf8").slice(0, maxChars);
  }
  return null;
}
