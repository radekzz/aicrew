import type { GateId, GateResult, GateStatus } from "@aicrew/shared";
import type { FindingRow, GateRow } from "@aicrew/persistence";

export interface GateEvaluation {
  results: GateResult[];
  /** Gates that must be repaired by code changes. */
  repairable: Array<{ gate: GateId; status: GateStatus; summary: string; output: string }>;
  /** Gates that cannot pass because tooling/environment is missing. */
  environmentBlocked: GateResult[];
  /** Gates that are not required and were not verified (reported as unverified). */
  unverified: GateResult[];
  passed: boolean;
}

export interface GatePolicy {
  gui: "web" | "mobile" | "game" | "desktop" | "none";
  hasE2eTooling: boolean;
  /** Gates that may be not_applicable/not_executed without failing the project. */
  optional: GateId[];
}

const TEST_GATES: GateId[] = ["unit_tests", "integration_tests", "e2e_tests"];

/**
 * Combines worker evidence (build/test/visual/perf/audit), review findings and
 * the previous cycle into the final gate table. Evidence rules:
 * - "not_executed" is never success; for a required gate it demands repair.
 * - "blocked" (tool missing) is reported and stops completion, but is not
 *   sent to an agent for a code repair.
 */
export function evaluateGates(input: {
  workerGates: GateResult[];
  reviewFindings: FindingRow[];
  securityFindings: FindingRow[];
  visualFindings: FindingRow[] | null;
  previous: GateRow[];
  policy: GatePolicy;
  /** Whether this cycle's security review actually ran (default true). */
  securityReviewed?: boolean;
}): GateEvaluation {
  const byGate = new Map<GateId, GateResult>();
  for (const g of input.workerGates) byGate.set(g.gate, g);

  // Code review gate: no unresolved blocking review findings.
  const openBlocking = input.reviewFindings.filter((f) => f.blocking && f.status === "open");
  byGate.set("code_review", {
    gate: "code_review",
    status: openBlocking.length ? "failed" : "passed",
    summary: openBlocking.length ? `${openBlocking.length} unresolved blocking review finding(s)` : "no unresolved blocking review findings",
    details: { open: openBlocking.map((f) => f.title) },
  });

  // Security gate: worker dependency audit + security review findings.
  const audit = byGate.get("security");
  const critical = input.securityFindings.filter((f) => f.status === "open" && (f.severity === "critical" || f.blocking));
  const secFailed = critical.length > 0 || audit?.status === "failed";
  const reviewed = input.securityReviewed ?? true;
  byGate.set("security", {
    gate: "security",
    // No evidence, no pass: without a completed security review the gate is blocked.
    status: secFailed ? "failed" : reviewed ? "passed" : "blocked",
    summary: [
      !reviewed ? "security review did not run in this cycle" : "",
      critical.length ? `${critical.length} unresolved critical security finding(s)` : "no unresolved critical security findings",
      audit ? `dependency audit: ${audit.summary}` : "dependency audit not available",
    ]
      .filter(Boolean)
      .join("; "),
    output: audit?.output,
    details: { critical: critical.map((f) => f.title) },
  });

  // Visual gate: screenshots captured by the worker + visual review.
  const vis = byGate.get("visual");
  if (vis && vis.status === "passed" && input.visualFindings) {
    const blockingVisual = input.visualFindings.filter((f) => f.blocking && f.status === "open");
    byGate.set("visual", {
      ...vis,
      status: blockingVisual.length ? "failed" : "passed",
      summary: blockingVisual.length ? `${blockingVisual.length} blocking visual defect(s): ${blockingVisual.map((f) => f.title).join("; ")}` : `${vis.summary}; visual review found no blocking defects`,
    });
  } else if (vis && vis.status === "passed" && !input.visualFindings) {
    byGate.set("visual", { ...vis, status: "not_executed", summary: `${vis.summary}; screenshots captured but not yet reviewed` });
  }

  // Regression gate: a test gate that passed in an earlier cycle must not fail now.
  const regressions: string[] = [];
  for (const g of TEST_GATES) {
    const now = byGate.get(g);
    const before = input.previous.filter((p) => p.gate === g && p.status === "passed");
    if (now?.status === "failed" && before.length) regressions.push(g);
  }
  const anyTestsRan = TEST_GATES.some((g) => byGate.get(g)?.status === "passed" || byGate.get(g)?.status === "failed");
  byGate.set("regression", {
    gate: "regression",
    status: regressions.length ? "failed" : anyTestsRan ? "passed" : "not_executed",
    summary: regressions.length
      ? `previously passing gates now fail: ${regressions.join(", ")}`
      : anyTestsRan
        ? "no regressions against previous cycles"
        : "no automated tests available to detect regressions",
  });

  // e2e is required for web GUIs (critical user flows must be verified).
  const e2e = byGate.get("e2e_tests");
  if (input.policy.gui === "web" && (!e2e || e2e.status === "not_applicable")) {
    byGate.set("e2e_tests", {
      gate: "e2e_tests",
      status: input.policy.hasE2eTooling ? "not_executed" : "blocked",
      summary: input.policy.hasE2eTooling
        ? "web application has no automated end-to-end tests for its critical user flows"
        : "no browser automation tooling available on the worker",
    });
  }

  const results = [...byGate.values()];
  const repairable: GateEvaluation["repairable"] = [];
  const environmentBlocked: GateResult[] = [];
  const unverified: GateResult[] = [];
  for (const r of results) {
    const optional = input.policy.optional.includes(r.gate);
    if (r.status === "passed" || r.status === "not_applicable") continue;
    if (r.status === "blocked") {
      if (optional) unverified.push(r);
      else environmentBlocked.push(r);
      continue;
    }
    if (r.status === "not_executed" && optional) {
      unverified.push(r);
      continue;
    }
    if (r.gate === "requirements") continue; // evaluated in acceptance
    repairable.push({ gate: r.gate, status: r.status, summary: r.summary, output: r.output ?? "" });
  }
  return { results, repairable, environmentBlocked, unverified, passed: repairable.length === 0 && environmentBlocked.length === 0 };
}

/** Which agent role repairs which gate. */
export function repairRoleForGate(gate: GateId, gui: GatePolicy["gui"]): string {
  switch (gate) {
    case "unit_tests":
    case "integration_tests":
    case "e2e_tests":
    case "regression":
      return "qa-engineer";
    case "security":
      return "security-engineer";
    case "documentation":
      return "documentation-engineer";
    case "visual":
      return gui === "game" ? "game-developer" : "frontend-developer";
    case "performance":
      return "performance-engineer";
    case "lint":
    case "compilation":
    case "build":
      return gui === "web" ? "frontend-developer" : gui === "game" ? "game-developer" : "backend-developer";
    default:
      return "backend-developer";
  }
}

export function defaultOptionalGates(gui: GatePolicy["gui"]): GateId[] {
  const optional: GateId[] = ["integration_tests", "performance", "lint"];
  if (gui !== "web") optional.push("visual", "e2e_tests");
  return optional;
}
