import { z } from "zod";

/**
 * Structured outputs produced by agents. Every schema is "strict": all
 * properties are required and unknown properties are rejected, because the
 * Codex CLI (OpenAI structured outputs) only accepts strict schemas.
 * Optional values are expressed as nullable.
 */

const Str = z.string();
const StrList = z.array(z.string());

export const FindingOut = z.strictObject({
  severity: z.enum(["critical", "major", "minor", "info"]),
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  title: Str,
  description: Str,
  evidence: Str,
  suggestion: Str,
  blocking: z.boolean(),
});

export const AnalysisOutput = z.strictObject({
  productSummary: Str,
  projectType: Str,
  targetPlatforms: StrList,
  requirements: z.array(
    z.strictObject({ id: Str, text: Str, priority: z.enum(["must", "should", "could"]) }),
  ),
  acceptanceCriteria: z.array(
    z.strictObject({
      id: Str,
      text: Str,
      requirementIds: StrList,
      verification: z.enum(["unit-test", "integration-test", "e2e-test", "visual", "inspection", "manual"]),
      mandatory: z.boolean(),
    }),
  ),
  assumptions: StrList,
  openQuestions: z.array(z.strictObject({ question: Str, blocking: z.boolean(), assumedAnswer: Str })),
  risks: StrList,
  productSpecificationMarkdown: Str,
  /**
   * True when the assignment asks not to commit / push / change the main branch until the user
   * says so. The studio then waits for the user's approval before delivery touches main.
   */
  deliveryRequiresApproval: z.boolean(),
});
export type AnalysisOutput = z.infer<typeof AnalysisOutput>;

export const ArchitectureOutput = z.strictObject({
  feasibility: z.strictObject({ feasible: z.boolean(), blockers: StrList, notes: Str }),
  architectureMarkdown: Str,
  stack: z.array(z.strictObject({ layer: Str, technology: Str, rationale: Str })),
  adapter: Str,
  commands: z.strictObject({
    install: z.string().nullable(),
    build: z.string().nullable(),
    test: z.string().nullable(),
    lint: z.string().nullable(),
    e2e: z.string().nullable(),
    preview: z.string().nullable(),
    previewUrl: z.string().nullable(),
  }),
  decisions: z.array(z.strictObject({ title: Str, context: Str, decision: Str, consequences: Str })),
  interfaces: z.array(z.strictObject({ name: Str, description: Str })),
  skills: StrList,
  requiredCapabilities: StrList,
  performanceTargets: StrList,
});
export type ArchitectureOutput = z.infer<typeof ArchitectureOutput>;

/**
 * One priority scale for agent-planned work (planner, input triage and user edits of implement/docs
 * tasks). Higher runs first. Bands: 80 = do first / explicitly requested by the user, 50 = normal,
 * 20 = nice-to-have. System tasks keep fixed priorities (set-up and planning 85-100, follow-ups of a
 * task = its priority + 5..30), so work already in progress (review, repair, merge) still finishes
 * before fresh work of the same band. Values outside [min, max] are clamped, never rejected.
 */
export const TASK_PRIORITY = { min: 1, max: 100, userRequested: 80, normal: 50, low: 20 } as const;

/** Clamps an agent- or user-chosen priority into the band of agent-planned work (non-numbers: normal). */
export function clampTaskPriority(n: number): number {
  if (!Number.isFinite(n)) return TASK_PRIORITY.normal;
  return Math.max(TASK_PRIORITY.min, Math.min(TASK_PRIORITY.max, Math.round(n)));
}

export const PlannedTask = z.strictObject({
  key: Str,
  title: Str,
  description: Str,
  role: Str,
  acceptanceCriteria: StrList,
  dependsOn: StrList,
  priority: z
    .number()
    .int()
    .describe("Relative importance 1-100, higher runs first: 80 = do first / user-requested, 50 = normal, 20 = nice-to-have. Out-of-range values are clamped."),
  requiredCapabilities: StrList,
  complexity: z.enum(["light", "standard", "complex"]),
  skills: StrList,
});
export type PlannedTask = z.infer<typeof PlannedTask>;

export const CustomRole = z.strictObject({
  id: Str,
  role: Str,
  instructions: Str,
  skills: StrList,
  requiredCapabilities: StrList,
});

export const PlanOutput = z.strictObject({
  tasks: z.array(PlannedTask),
  customRoles: z.array(CustomRole),
  cancelTaskKeys: StrList,
  notes: Str,
});
export type PlanOutput = z.infer<typeof PlanOutput>;

export const ReviewOutput = z.strictObject({
  approve: z.boolean(),
  summary: Str,
  findings: z.array(FindingOut),
});
export type ReviewOutput = z.infer<typeof ReviewOutput>;

export const ImplementationReport = z.strictObject({
  summary: Str,
  filesChanged: StrList,
  testsAdded: StrList,
  /** Work the agent did not finish. Never checks that only the studio can run (see verificationPending). */
  incomplete: StrList,
  rootCause: z.string().nullable(),
  notes: Str,
  /** Checks the agent could not run itself (e.g. engine tooling outside its sandbox); the studio runs them. */
  verificationPending: StrList,
  /** Findings or requirements the agent cannot resolve without a decision by the user (one question each). */
  needsUserDecision: StrList,
});
export type ImplementationReport = z.infer<typeof ImplementationReport>;

export const AcceptanceOutput = z.strictObject({
  overall: z.enum(["accepted", "rejected"]),
  summary: Str,
  criteria: z.array(
    z.strictObject({
      id: Str,
      status: z.enum(["verified", "failed", "unverified"]),
      evidence: Str,
      notes: Str,
    }),
  ),
  repairs: z.array(z.strictObject({ title: Str, description: Str, criteriaIds: StrList })),
});
export type AcceptanceOutput = z.infer<typeof AcceptanceOutput>;

export const VisualReviewOutput = z.strictObject({
  summary: Str,
  findings: z.array(FindingOut),
  checked: StrList,
});
export type VisualReviewOutput = z.infer<typeof VisualReviewOutput>;

export const RetrospectiveOutput = z.strictObject({
  successfulStrategies: StrList,
  repeatedFailures: StrList,
  usefulSkills: StrList,
  inefficientWorkflows: StrList,
  providerObservations: StrList,
  commonReviewFindings: StrList,
  decompositionImprovements: StrList,
  recommendations: StrList,
});
export type RetrospectiveOutput = z.infer<typeof RetrospectiveOutput>;

/** A change to the project-level acceptance criteria proposed by an input triage. */
export const ProjectCriterionChange = z.strictObject({
  action: z.enum(["add", "update", "remove"]),
  /** Existing criterion id for update/remove; null (or a new id) for add. */
  id: z.string().nullable(),
  text: Str,
  mandatory: z.boolean(),
  verification: z.enum(["unit-test", "integration-test", "e2e-test", "visual", "inspection", "manual"]),
});
export type ProjectCriterionChange = z.infer<typeof ProjectCriterionChange>;

/**
 * Triage of a user input added to an existing project. The engine applies the decision:
 * add_tasks (new tasks, nothing cancelled), update_criteria, replan (the existing replan path),
 * no_change, or needs_decision (asks the user `question`).
 */
export const InputTriageOutput = z.strictObject({
  decision: z.enum(["add_tasks", "update_criteria", "replan", "no_change", "needs_decision"]),
  summary: Str,
  /** New tasks (add_tasks); same shape and validation as planner tasks. */
  tasks: z.array(PlannedTask).nullable(),
  /** Changes to project acceptance criteria and/or to acceptance criteria of not-yet-completed tasks. */
  criteria: z
    .strictObject({
      project: z.array(ProjectCriterionChange),
      tasks: z.array(z.strictObject({ taskKey: Str, acceptanceCriteria: StrList })),
    })
    .nullable(),
  /** The question for the user (needs_decision). */
  question: z.string().nullable(),
});
export type InputTriageOutput = z.infer<typeof InputTriageOutput>;

export const OUTPUT_SCHEMAS = {
  analysis: AnalysisOutput,
  architecture: ArchitectureOutput,
  planning: PlanOutput,
  review: ReviewOutput,
  "security-review": ReviewOutput,
  "visual-review": VisualReviewOutput,
  implement: ImplementationReport,
  repair: ImplementationReport,
  conflict: ImplementationReport,
  docs: ImplementationReport,
  acceptance: AcceptanceOutput,
  retrospective: RetrospectiveOutput,
  "input-triage": InputTriageOutput,
} as const;
export type OutputSchemaKey = keyof typeof OUTPUT_SCHEMAS;

/** JSON Schema (draft 2020-12 compatible subset) suitable for both Claude Code and Codex. */
export function outputJsonSchema(key: OutputSchemaKey): Record<string, unknown> {
  const schema = z.toJSONSchema(OUTPUT_SCHEMAS[key], { target: "draft-7" }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
