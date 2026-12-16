import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentExecutionRequest, AgentExecutionResult, AIProvider } from "@aicrew/provider-sdk";
import * as app from "./demo-app.ts";

/**
 * Scripted stand-in for an AI agent, used only to record the README screenshots (capture.ts).
 * It takes the place of one built-in provider, writes the files from demo-app.ts and returns
 * fixed answers; git, installs, builds, tests and the browser checks of the studio run for real.
 */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), res()), { once: true });
  });

const finding = (title: string, file: string, description: string, suggestion: string, evidence: string) => ({ severity: "major", file, line: null, title, description, evidence, suggestion, blocking: true });

const task = (key: string, title: string, role: string, dependsOn: string[], priority: number, complexity = "standard") => ({
  key, title, description: title, role, acceptanceCriteria: [`${title}: covered by the studio checks`], dependsOn, priority, requiredCapabilities: [], complexity, skills: [],
});

const CODE: Record<string, Record<string, string>> = { scaffold: app.scaffold, board: app.board, filters: app.filters, session: app.session, "board-ui": app.ui };

function answer(type: string, key: string): { output: Record<string, unknown>; files?: Record<string, string>; ms: number } {
  const report = (summary: string, files: Record<string, string>, rootCause: string | null = null) => ({
    files,
    output: { summary, filesChanged: Object.keys(files), testsAdded: Object.keys(files).filter((f) => f.startsWith("test/")), incomplete: [], rootCause, notes: "", verificationPending: [], needsUserDecision: [] },
  });
  const criteria = [
    ["AC1", "Cards can be moved between To do, In progress and Done", "unit-test", "unit_tests gate: test/board.test.js"],
    ["AC2", "Cards can be filtered by text and label", "unit-test", "unit_tests gate: test/filters.test.js"],
    ["AC3", "Sessions expire after a day", "unit-test", "unit_tests gate: test/session.test.js"],
    ["AC4", "The board is usable on phone, tablet and desktop", "visual", "visual gate: home-mobile.png, home-tablet.png, home-desktop.png"],
  ];
  switch (type) {
    case "analysis":
      return {
        ms: 2500,
        output: {
          productSummary: "A responsive task board with sign-in, three columns, filtering and persistent storage",
          projectType: "web application",
          targetPlatforms: ["web"],
          requirements: criteria.map(([id, text]) => ({ id: id.replace("AC", "R"), text, priority: "must" })),
          acceptanceCriteria: criteria.map(([id, text, verification]) => ({ id, text, requirementIds: [id.replace("AC", "R")], verification, mandatory: true })),
          assumptions: ["One user per browser"],
          openQuestions: [],
          risks: [],
          productSpecificationMarkdown: "# Taskboard\n\nA responsive task board.",
          deliveryRequiresApproval: false,
        },
      };
    case "architecture":
      return {
        ms: 2500,
        output: {
          feasibility: { feasible: true, blockers: [], notes: "" },
          architectureMarkdown: "# Architecture\n\nStatic web app built with Vite; logic in small tested modules.",
          stack: [{ layer: "build", technology: "Vite", rationale: "fast and simple" }],
          adapter: "nodejs",
          commands: { install: null, build: null, test: null, lint: null, e2e: null, preview: null, previewUrl: null },
          decisions: [{ title: "Keep the logic in small tested modules", context: "The board must stay easy to change", decision: "Pure functions for board, filters and session", consequences: "Unit tests need no browser" }],
          interfaces: [],
          skills: [],
          requiredCapabilities: ["nodejs"],
          performanceTargets: [],
        },
      };
    case "planning":
      return {
        ms: 2500,
        output: {
          tasks: [
            task("scaffold", "Project skeleton", "frontend-developer", [], 70, "light"),
            task("session", "Sign-in sessions", "backend-developer", ["scaffold"], 60),
            task("board", "Columns and cards", "backend-developer", ["scaffold"], 60),
            task("filters", "Filter cards", "backend-developer", ["scaffold"], 50),
            task("board-ui", "Board user interface", "frontend-developer", ["session", "board", "filters"], 50),
            task("docs", "README", "documentation-engineer", ["board-ui"], 20, "light"),
          ],
          customRoles: [],
          cancelTaskKeys: [],
          notes: "Three modules can be built at the same time; the user interface joins them.",
        },
      };
    case "implement":
      return { ms: key === "scaffold" ? 3000 : key === "session" ? 5000 : 14_000, ...report(`Implemented ${key}`, CODE[key] ?? {}) };
    case "docs":
      return { ms: 3000, ...report("Wrote the README", app.docs) };
    case "repair":
      return key.startsWith("session")
        ? { ms: 14_000, ...report("Sessions now expire after a day", app.sessionFixed, "createSession stored no expiry time") }
        : { ms: 6000, ...report("Columns stack on small screens", app.uiFixed, "The columns had a fixed minimum width and no mobile layout") };
    case "review": {
      const first = key === "session-review1";
      return {
        ms: first ? 3000 : 5000,
        output: first
          ? { approve: false, summary: "Sessions never expire.", findings: [finding("Sessions never expire", "src/session.js", "isValid accepts any session with a user, however old it is.", "Store an expiry time and check it.", "isValid = (session) => Boolean(session?.user)")] }
          : { approve: true, summary: "The change does what the task asks and is covered by tests.", findings: [] },
      };
    }
    case "security-review":
      return { ms: 3000, output: { approve: true, summary: "No problems found.", findings: [] } };
    case "visual-review":
      return {
        ms: 3000,
        output: {
          summary: key === "visual-1" ? "The board does not fit on a phone." : "The layout works on all three screen sizes.",
          findings: key === "visual-1" ? [finding("Board is wider than a phone screen", "src/style.css", "On the mobile screenshot two of the three columns are cut off.", "Stack the columns on small screens.", "home-mobile.png")] : [],
          checked: ["mobile", "tablet", "desktop"],
        },
      };
    case "acceptance":
      return { ms: 3000, output: { overall: "accepted", summary: "All criteria are verified.", criteria: criteria.map(([id, , , evidence]) => ({ id, status: "verified", evidence, notes: "" })), repairs: [] } };
    case "retrospective":
      return { ms: 500, output: { successfulStrategies: [], repeatedFailures: [], usefulSkills: [], inefficientWorkflows: [], providerObservations: [], commonReviewFindings: [], decompositionImprovements: [], recommendations: [] } };
    default:
      throw new Error(`the demo has no answer for ${type}`);
  }
}

class DemoProvider implements AIProvider {
  id: string;
  name: string;
  constructor(id: string, name: string) {
    this.id = id;
    this.name = name;
  }
  async getCapabilities() {
    return { streaming: true, structuredOutput: true, codeEditing: true, workingDirectory: true, cancellation: true, timeouts: true, sessionContinuation: false, toolPermissions: false, osSandbox: false, vision: true, usageReporting: "none" as const, maxComplexity: "complex" as const, models: [] };
  }
  async checkAvailability() {
    return { installed: true, authenticated: "yes" as const, available: true, reason: "scripted demo" };
  }
  async cancel() {}
  async getUsage() {
    return { executions: 0, succeeded: 0, failed: 0, inputTokens: null, outputTokens: null, remainingQuota: null };
  }
  async execute(req: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    const [, type = "", key = ""] = req.prompt.match(/## Your task \(([\w-]+), key ([^)]+)\)/) ?? [];
    const a = answer(type, key);
    await sleep(a.ms, req.signal);
    for (const [rel, content] of Object.entries(a.files ?? {})) {
      const p = join(req.cwd, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
      req.onEvent?.({ stream: "tool", text: `write ${rel}` });
    }
    return { status: "succeeded", output: a.output, text: "", sessionId: null, failureClass: null, error: null, retryAfterMs: null, usage: null, durationMs: Date.now() - started };
  }
}

// capture.ts loads this module twice: demo-provider.ts?claude-code and demo-provider.ts?codex.
export default () => (import.meta.url.endsWith("?codex") ? new DemoProvider("codex", "Codex") : new DemoProvider("claude-code", "Claude Code"));
