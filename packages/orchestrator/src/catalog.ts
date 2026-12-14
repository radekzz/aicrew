import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinition } from "@aicrew/shared";
import type { Store } from "@aicrew/persistence";
import { CATALOG_ID, loadAgentDefinitions, loadSkills, loadWorkflows, renderFrontMatter, SkillInput, type Skill, type WorkflowProfile } from "@aicrew/skills-engine";

export type CatalogSource = "builtin" | "custom" | "overridden";

/**
 * Agent roles and skills: the built-in file catalog from the repository (agents/, skills/), then
 * the installation's user catalog ($STUDIO_HOME/catalog/agents/<id>.md and
 * $STUDIO_HOME/catalog/skills/<id>/SKILL.md). A user entry with a built-in id overrides it.
 * User edits are never written into the repository. Per-project dynamic roles come from the database.
 */
export class Catalog {
  agents: Map<string, AgentDefinition>;
  skills: Map<string, Skill>;
  workflows: Map<string, WorkflowProfile>;
  errors: string[];
  private repoRoot: string;
  private userDir: string | null;
  private builtinAgents = new Set<string>();
  private builtinSkills = new Set<string>();
  private userAgents = new Set<string>();
  private userSkills = new Set<string>();

  constructor(repoRoot: string, userDir: string | null = null) {
    this.repoRoot = repoRoot;
    this.userDir = userDir;
    const a = loadAgentDefinitions(join(repoRoot, "agents"));
    const s = loadSkills(join(repoRoot, "skills"));
    const w = loadWorkflows(join(repoRoot, "workflows"));
    this.agents = a.agents;
    this.skills = s.skills;
    this.workflows = w.workflows;
    this.errors = [...a.errors, ...s.errors, ...w.errors];
    this.builtinAgents = new Set(a.agents.keys());
    this.builtinSkills = new Set(s.skills.keys());
    if (userDir) {
      const ua = loadAgentDefinitions(join(userDir, "agents"));
      const us = loadSkills(join(userDir, "skills"));
      for (const [id, def] of ua.agents) {
        if (!CATALOG_ID.test(id)) continue;
        this.agents.set(id, def);
        this.userAgents.add(id);
      }
      for (const [id, sk] of us.skills) {
        if (!CATALOG_ID.test(id)) continue;
        this.skills.set(id, sk);
        this.userSkills.add(id);
      }
      this.errors.push(...ua.errors.map((e) => `user catalog: ${e}`), ...us.errors.map((e) => `user catalog: ${e}`));
    }
  }

  reload(): void {
    const fresh = new Catalog(this.repoRoot, this.userDir);
    this.agents = fresh.agents;
    this.skills = fresh.skills;
    this.workflows = fresh.workflows;
    this.errors = fresh.errors;
    this.builtinAgents = fresh.builtinAgents;
    this.builtinSkills = fresh.builtinSkills;
    this.userAgents = fresh.userAgents;
    this.userSkills = fresh.userSkills;
  }

  agentSource(id: string): CatalogSource {
    return this.userAgents.has(id) ? (this.builtinAgents.has(id) ? "overridden" : "custom") : "builtin";
  }
  skillSource(id: string): CatalogSource {
    return this.userSkills.has(id) ? (this.builtinSkills.has(id) ? "overridden" : "custom") : "builtin";
  }

  // ------------------------------------------------------------------ user catalog writes

  /** Creates or replaces a user role (overrides a built-in with the same id). Throws 400 on invalid input. */
  saveAgent(id: string, input: Record<string, unknown>, opts: { create?: boolean } = {}): AgentDefinition {
    checkId(id);
    if (opts.create && this.agents.has(id)) throw httpError(409, `a role with id "${id}" already exists`);
    const { id: _ignored, instructions, ...rest } = input;
    if (typeof instructions !== "string" || !instructions.trim()) throw httpError(400, "instructions (the Markdown body) are required");
    if (instructions.length > 64_000) throw httpError(400, "instructions are longer than 64000 characters");
    const def = AgentDefinition.parse({ ...rest, id, instructions: instructions.trim() }); // ZodError -> 400
    const { instructions: body, ...front } = def;
    const dir = this.ensureDir("agents");
    atomicWrite(join(dir, `${id}.md`), renderFrontMatter(front, body));
    this.reload();
    const loaded = this.agents.get(id);
    if (!loaded || !this.userAgents.has(id)) throw httpError(400, `the role could not be loaded back: ${this.errors.find((e) => e.includes(id)) ?? "unknown error"}`);
    return loaded;
  }

  /** Removes a user role: a custom one disappears, an override falls back to the built-in. Built-ins cannot be deleted. */
  deleteAgent(id: string): CatalogSource | null {
    checkId(id);
    if (!this.userAgents.has(id)) {
      if (this.builtinAgents.has(id)) throw httpError(400, `"${id}" is a built-in role: it can be overridden but not deleted`);
      throw httpError(404, `role "${id}" not found`);
    }
    const file = join(this.ensureDir("agents"), `${id}.md`);
    rmSync(file, { force: true });
    this.reload();
    return this.builtinAgents.has(id) ? "builtin" : null;
  }

  saveSkill(id: string, raw: unknown, opts: { create?: boolean } = {}): Skill {
    checkId(id);
    if (opts.create && this.skills.has(id)) throw httpError(409, `a skill named "${id}" already exists`);
    const s = SkillInput.parse(raw); // ZodError -> 400
    const lower = (xs: string[]) => [...new Set(xs.map((x) => x.toLowerCase()))];
    const front = { name: id, description: s.description, version: s.version, triggers: lower(s.triggers), adapters: lower(s.adapters), ...(s.roles.length ? { roles: lower(s.roles) } : {}) };
    const dir = join(this.ensureDir("skills"), id);
    safeMkdir(dir);
    atomicWrite(join(dir, "SKILL.md"), renderFrontMatter(front, s.body));
    this.reload();
    const loaded = this.skills.get(id);
    if (!loaded || !this.userSkills.has(id)) throw httpError(400, `the skill could not be loaded back: ${this.errors.find((e) => e.includes(id)) ?? "unknown error"}`);
    return loaded;
  }

  deleteSkill(id: string): CatalogSource | null {
    checkId(id);
    if (!this.userSkills.has(id)) {
      if (this.builtinSkills.has(id)) throw httpError(400, `"${id}" is a built-in skill: it can be overridden but not deleted`);
      throw httpError(404, `skill "${id}" not found`);
    }
    const dir = join(this.ensureDir("skills"), id);
    if (lstatSync(dir).isSymbolicLink()) throw httpError(400, "refusing to delete a symbolic link");
    rmSync(dir, { recursive: true, force: true });
    this.reload();
    return this.builtinSkills.has(id) ? "builtin" : null;
  }

  private ensureDir(kind: "agents" | "skills"): string {
    if (!this.userDir) throw httpError(400, "this studio has no user catalog directory");
    safeMkdir(this.userDir);
    const dir = join(this.userDir, kind);
    safeMkdir(dir);
    return dir;
  }

  /** Resolves a role for a project: project-specific dynamic roles override global ones. */
  role(store: Store, projectId: string, roleId: string | null | undefined): AgentDefinition {
    const id = (roleId ?? "").trim();
    const custom = store.listRoles(projectId).find((r) => r.id === id);
    if (custom) {
      const parsed = AgentDefinition.safeParse({ ...custom.definition, id });
      if (parsed.success) return parsed.data;
    }
    const global = this.agents.get(id);
    if (global) return global;
    // Unknown role names from the planner map onto the closest generic engineer.
    const fallback = /front|ui|web/.test(id)
      ? "frontend-developer"
      : /mobile|ios|android|expo/.test(id)
        ? "mobile-developer"
        : /test|qa/.test(id)
          ? "qa-engineer"
          : /doc/.test(id)
            ? "documentation-engineer"
            : /game|unity|unreal/.test(id)
              ? "game-developer"
              : /data|sql|db/.test(id)
                ? "database-engineer"
                : /devops|infra|ci/.test(id)
                  ? "devops-engineer"
                  : "backend-developer";
    return this.agents.get(fallback)!;
  }
}

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

function checkId(id: string): void {
  if (!CATALOG_ID.test(id)) throw httpError(400, "ids are 1-64 lower-case letters, digits and dashes, starting with a letter or digit");
}

/** Creates a private directory; refuses symbolic links (no writes escaping the catalog). */
function safeMkdir(dir: string): void {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw httpError(400, `${dir} is not a plain directory`);
    return;
  }
  mkdirSync(dir, { mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* windows */
  }
}

/** Mode-600 temp file + rename: readers never see a partial file; a symlink at the target is replaced, not followed. */
function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* windows */
  }
  renameSync(tmp, path);
}
