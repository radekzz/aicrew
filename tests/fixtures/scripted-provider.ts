import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentExecutionRequest, AgentExecutionResult, AIProvider } from "@aicrew/provider-sdk";

/**
 * Deterministic provider used by integration tests. It behaves like a coding
 * agent (writes real files in the worktree) for a tiny "slugify" Node library
 * and returns valid structured outputs, so the whole studio pipeline runs for
 * real (git, sandboxed npm/test commands, gates) without an AI subscription.
 *
 * Scenario knobs live on globalThis.__scripted (same process as the worker).
 */
export interface ScriptState {
  calls: Array<{ provider: string; type: string; key: string }>;
  /** provider -> task types that fail once with a rate limit */
  rateLimitOnce: Record<string, string[]>;
  /** when true, the docs task also adds a failing test (Scenario G) */
  injectFailingTest: boolean;
  /** delay per call in ms (lets tests interrupt executions) */
  delayMs: number;
  /** output of the next input triages (default: no_change) */
  triage?: Record<string, unknown> | null;
  /** prompts seen per task key (latest) */
  prompts?: Record<string, string>;
}

export function state(): ScriptState {
  const g = globalThis as unknown as { __scripted?: ScriptState };
  g.__scripted ??= { calls: [], rateLimitOnce: {}, injectFailingTest: false, delayMs: 0 };
  return g.__scripted;
}

const write = (root: string, rel: string, content: string) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};

const empty = { inputTokens: 10, outputTokens: 5 };

export class ScriptedProvider implements AIProvider {
  id: string;
  name: string;
  constructor(id: string) {
    this.id = id;
    this.name = `Scripted ${id}`;
  }
  async getCapabilities() {
    return { streaming: true, structuredOutput: true, codeEditing: true, workingDirectory: true, cancellation: true, timeouts: true, sessionContinuation: false, toolPermissions: false, osSandbox: false, vision: true, usageReporting: "tokens" as const, maxComplexity: "complex" as const, models: [] };
  }
  async checkAvailability() {
    return { installed: true, authenticated: "yes" as const, available: true, reason: "test provider" };
  }
  async cancel() {}
  async getUsage() {
    return { executions: 0, succeeded: 0, failed: 0, inputTokens: null, outputTokens: null, remainingQuota: null };
  }

  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const st = state();
    const m = req.prompt.match(/## Your task \(([\w-]+), key ([^)]+)\)/);
    const type = m?.[1] ?? "unknown";
    const key = m?.[2] ?? "?";
    st.calls.push({ provider: this.id, type, key });
    (st.prompts ??= {})[key] = req.prompt;
    req.onEvent?.({ stream: "stdout", text: `[${this.id}] working on ${type} ${key}` });
    if (st.delayMs) await new Promise((r) => setTimeout(r, st.delayMs));
    const ok = (output: Record<string, unknown>): AgentExecutionResult => ({ status: "succeeded", output, text: "done", sessionId: null, failureClass: null, error: null, retryAfterMs: null, usage: empty, durationMs: 5 });
    const rl = st.rateLimitOnce[this.id];
    if (rl?.includes(type)) {
      st.rateLimitOnce[this.id] = rl.filter((t) => t !== type);
      return { status: "failed", output: null, text: "", sessionId: null, failureClass: "rate_limited", error: "usage limit reached, try again in 30 minutes", retryAfterMs: 30 * 60_000, usage: null, durationMs: 1 };
    }
    const impl = (summary: string, files: string[]) => ok({ summary, filesChanged: files, testsAdded: files.filter((f) => f.includes("test")), incomplete: [], rootCause: null, notes: "", verificationPending: [] });

    switch (type) {
      case "analysis":
        return ok({
          productSummary: "A tiny slugify library for Node.js",
          projectType: "library",
          targetPlatforms: ["node"],
          requirements: [{ id: "R1", text: "slugify(text) lower-cases and joins words with '-'", priority: "must" }],
          acceptanceCriteria: [{ id: "AC1", text: "slugify('Hello World') returns 'hello-world' (unit tested)", requirementIds: ["R1"], verification: "unit-test", mandatory: true }],
          assumptions: ["ASCII input only"],
          openQuestions: [{ question: "Unicode transliteration?", blocking: false, assumedAnswer: "out of scope" }],
          risks: [],
          productSpecificationMarkdown: "# Slugify\n\nExports `slugify(text)`.",
        });
      case "architecture":
        return ok({
          feasibility: { feasible: true, blockers: [], notes: "" },
          architectureMarkdown: "# Architecture\n\nSingle ESM module `src/slugify.js`, tests with node:test.",
          stack: [{ layer: "runtime", technology: "Node.js", rationale: "required" }],
          adapter: "nodejs",
          commands: { install: null, build: null, test: "npm test", lint: null, e2e: null, preview: null, previewUrl: null },
          decisions: [{ title: "Use node:test", context: "zero deps", decision: "node:test", consequences: "no install needed" }],
          interfaces: [{ name: "slugify", description: "slugify(text: string): string" }],
          skills: ["nodejs"],
          requiredCapabilities: ["nodejs"],
          performanceTargets: [],
        });
      case "planning":
        return ok({
          tasks: [
            { key: "core", title: "Implement slugify", description: "Implement src/slugify.js with tests", role: "backend-developer", acceptanceCriteria: ["AC1 covered by a unit test"], dependsOn: [], priority: 60, requiredCapabilities: ["nodejs"], complexity: "standard", skills: [] },
            { key: "docs", title: "README", description: "Document usage", role: "documentation-engineer", acceptanceCriteria: ["README explains install and test"], dependsOn: ["core"], priority: 20, requiredCapabilities: [], complexity: "light", skills: [] },
          ],
          customRoles: [],
          cancelTaskKeys: [],
          notes: "two tasks",
        });
      case "input-triage":
        return ok(st.triage ?? { decision: "no_change", summary: "nothing to do", tasks: null, criteria: null, question: null });
      case "implement": {
        if (key !== "core") {
          // Work added later (e.g. by an input triage): a small file of its own.
          write(req.cwd, `notes/${key}.md`, `# ${key}\n\nAdded for task ${key}.\n`);
          return impl(`added notes/${key}.md`, [`notes/${key}.md`]);
        }
        write(req.cwd, "package.json", JSON.stringify({ name: "slugify-lib", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2));
        write(req.cwd, "src/slugify.js", "export function slugify(text) {\n  return text.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-');\n}\n");
        write(req.cwd, "test/slugify.test.js", "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/slugify.js';\n\ntest('hello world', () => assert.equal(slugify('Hello World'), 'hello-world'));\n");
        return impl("implemented slugify", ["package.json", "src/slugify.js", "test/slugify.test.js"]);
      }
      case "docs": {
        write(req.cwd, "README.md", `# slugify-lib\n\nA tiny dependency-free slugify function for Node.js.\n\n## Install\n\nClone the repository; there are no runtime dependencies, so \`npm install\` completes instantly.\n\n## Usage\n\n\`\`\`js\nimport { slugify } from './src/slugify.js';\nslugify('Hello World'); // 'hello-world'\n\`\`\`\n\n## Test\n\nRun \`npm test\` (uses the built-in node:test runner).\n\n## Project structure\n\n- src/slugify.js - implementation\n- test/ - unit tests\n`);
        const files = ["README.md"];
        if (st.injectFailingTest) {
          write(req.cwd, "test/extra.test.js", "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/slugify.js';\n\ntest('underscore separator', () => assert.equal(slugify('A B'), 'a_b'));\n");
          files.push("test/extra.test.js");
        }
        return impl("wrote README", files);
      }
      case "repair": {
        const p = join(req.cwd, "test/extra.test.js");
        if (existsSync(p)) writeFileSync(p, readFileSync(p, "utf8").replace("'a_b'", "'a-b'").replace("underscore separator", "dash separator"));
        return ok({ summary: "fixed wrong expectation in test/extra.test.js", filesChanged: ["test/extra.test.js"], testsAdded: [], incomplete: [], rootCause: "test expected '_' separator contradicting R1", notes: "", verificationPending: [] });
      }
      case "review":
      case "security-review":
        return ok({ approve: true, summary: "looks good", findings: [] });
      case "visual-review":
        return ok({ summary: "ok", findings: [], checked: [] });
      case "acceptance":
        return ok({ overall: "accepted", summary: "AC1 verified by unit test", criteria: [{ id: "AC1", status: "verified", evidence: "unit_tests gate passed: test/slugify.test.js", notes: "" }], repairs: [] });
      case "retrospective":
        return ok({ successfulStrategies: ["small tasks"], repeatedFailures: [], usefulSkills: ["nodejs"], inefficientWorkflows: [], providerObservations: [], commonReviewFindings: [], decompositionImprovements: [], recommendations: ["keep tasks small"] });
      default:
        return { status: "failed", output: null, text: "", sessionId: null, failureClass: "provider_failure", error: `unknown task type ${type}`, retryAfterMs: null, usage: null, durationMs: 1 };
    }
  }
}
