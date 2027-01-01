import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { slugify } from "@aicrew/shared";
import type { Store } from "@aicrew/persistence";

/**
 * Structured project memory (spec section 9). The database is the source of
 * truth; every document is mirrored to <dataDir>/<projectId>/project-memory/
 * so it is human-readable and survives restarts.
 */
export class ProjectMemory {
  private store: Store;
  private dataDir: string;

  constructor(store: Store, dataDir: string) {
    this.store = store;
    this.dataDir = dataDir;
  }

  dir(projectId: string): string {
    return join(this.dataDir, projectId, "project-memory");
  }

  put(projectId: string, path: string, content: string): void {
    this.store.putDoc(projectId, path, content);
    const file = join(this.dir(projectId), path);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    } catch {
      /* mirror failures never break the workflow; DB remains authoritative */
    }
  }

  get(projectId: string, path: string): string | null {
    return this.store.getDoc(projectId, path);
  }

  /**
   * Stores a binary file (an image of a user input). Only the memory folder holds it: the database
   * keeps text documents. So, unlike in put, a failed write is an error.
   */
  putFile(projectId: string, path: string, content: Buffer): void {
    const file = join(this.dir(projectId), path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  getFile(projectId: string, path: string): Buffer | null {
    const file = join(this.dir(projectId), path);
    return existsSync(file) ? readFileSync(file) : null;
  }

  addDecision(projectId: string, title: string, body: string): string {
    const existing = this.store.listDocs(projectId).filter((d) => d.path.startsWith("decisions/")).length;
    const path = `decisions/${String(existing + 1).padStart(3, "0")}-${slugify(title, 50)}.md`;
    this.put(projectId, path, body);
    return path;
  }

  /** project-state.json snapshot: a compact machine-readable view of the workflow. */
  snapshot(projectId: string): void {
    const p = this.store.getProject(projectId);
    if (!p) return;
    const tasks = this.store.listTasks(projectId);
    const state = {
      id: p.id,
      name: p.name,
      status: p.status,
      phase: p.phase,
      adapter: p.adapter,
      repoPath: p.repoPath,
      homeWorkerId: p.homeWorkerId,
      counters: p.counters,
      blocker: p.blocker,
      updatedAt: new Date(p.updatedAt).toISOString(),
      tasks: tasks.map((t) => ({ key: t.key, type: t.type, status: t.status, role: t.role, deps: t.dependencies, attempts: t.attempts, commit: t.commitSha })),
      gates: this.store.latestGates(projectId).map((g) => ({ gate: g.gate, status: g.status, cycle: g.cycle })),
      criteria: this.store.listCriteria(projectId).map((c) => ({ id: c.id, status: c.status, mandatory: c.mandatory })),
    };
    this.put(projectId, "project-state.json", JSON.stringify(state, null, 2));
  }
}
