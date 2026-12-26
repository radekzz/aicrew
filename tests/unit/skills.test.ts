import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadAgentDefinitions, loadSkills, selectSkills } from "@aicrew/skills-engine";
import { systemPrompt } from "../../packages/orchestrator/src/prompts.ts";
import { README, renderLibraryReadme } from "../../scripts/skill-library.ts";

const root = join(import.meta.dirname, "../..");
const { skills, errors } = loadSkills(join(root, "skills"));
const { agents } = loadAgentDefinitions(join(root, "agents"));
const pick = (role: string, adapter: string, context: string) =>
  selectSkills(skills, { context, adapter, role, requested: agents.get(role)!.skills, limit: 5 }).map((s) => s.name);

describe("built-in skills", () => {
  it("load without errors and reach the agent complete", () => {
    expect(errors).toEqual([]);
    const role = agents.get("game-developer")!;
    const cut = [...skills.values()].filter((s) => systemPrompt(role, [s], "code").includes("characters omitted"));
    expect(cut.map((s) => s.name)).toEqual([]);
  });

  it("can all be selected, and roles name only existing skills and roles", () => {
    const assigned = [...agents.values()].flatMap((a) => a.skills);
    expect(assigned.filter((s) => !skills.has(s))).toEqual([]);
    expect([...skills.values()].flatMap((s) => s.roles).filter((r) => !agents.has(r))).toEqual([]);
    const dead = [...skills.values()].filter((s) => !s.triggers.length && !s.adapters.length && !assigned.includes(s.name));
    expect(dead.map((s) => s.name)).toEqual([]);
  });

  it("keep security and browser tests for a web login", () => {
    const names = pick("frontend-developer", "react", "React web app with a login form");
    expect(names).toEqual(expect.arrayContaining(["security", "playwright"]));
  });

  it("do not give game skills to web projects", () => {
    for (const role of agents.keys()) {
      expect(pick(role, "react", "React web app dashboard with login").filter((n) => n.startsWith("gamedev-") && !agents.get(role)!.skills.includes(n))).toEqual([]);
    }
  });
});

describe("skill library", () => {
  it("has every skill in one category and an up-to-date README", () => {
    expect(readFileSync(README, "utf8")).toBe(renderLibraryReadme());
  });
});
