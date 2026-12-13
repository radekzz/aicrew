import { join } from "node:path";
import { AgentDefinition } from "@aicrew/shared";
import type { Store } from "@aicrew/persistence";
import { loadAgentDefinitions, loadSkills, loadWorkflows, type Skill, type WorkflowProfile } from "@aicrew/skills-engine";

/** Agent roles and skills: file based catalog + per-project dynamic roles from the database. */
export class Catalog {
  agents: Map<string, AgentDefinition>;
  skills: Map<string, Skill>;
  workflows: Map<string, WorkflowProfile>;
  errors: string[];
  private repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
    const a = loadAgentDefinitions(join(repoRoot, "agents"));
    const s = loadSkills(join(repoRoot, "skills"));
    const w = loadWorkflows(join(repoRoot, "workflows"));
    this.agents = a.agents;
    this.skills = s.skills;
    this.workflows = w.workflows;
    this.errors = [...a.errors, ...s.errors, ...w.errors];
  }

  reload(): void {
    const fresh = new Catalog(this.repoRoot);
    this.agents = fresh.agents;
    this.skills = fresh.skills;
    this.workflows = fresh.workflows;
    this.errors = fresh.errors;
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
