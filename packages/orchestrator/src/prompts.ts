import { packContext, truncateMiddle, TERMINAL_TASK_STATUSES, type AgentDefinition, type ContextSection } from "@aicrew/shared";
import type { CriterionRow, FindingRow, Project, Task } from "@aicrew/persistence";
import type { Skill } from "@aicrew/skills-engine";
import { UNTRUSTED_CONTENT_NOTICE, untrusted } from "@aicrew/security";

/** Marker replaced by the worker with runtime context (diff, file list, outputs). */
export const RUNTIME_CONTEXT_MARKER = "<<<STUDIO_RUNTIME_CONTEXT>>>";

const CONTEXT_BUDGET = 60_000;

export function systemPrompt(role: AgentDefinition, skills: Skill[], mode: "structured" | "code"): string {
  const skillText = skills.map((s) => `### Skill: ${s.name} (v${s.version})\n${truncateMiddle(s.body, 3000)}`).join("\n\n");
  return [
    `You are the ${role.role} of AICrew Studio, an autonomous software development organisation.`,
    `Responsibilities: ${role.responsibilities.join("; ") || role.role}.`,
    "",
    role.instructions,
    "",
    "Operating principles:",
    "- Work autonomously. Make reasonable technical decisions yourself and state them; never ask the user routine questions.",
    "- Ground every statement in the actual repository and evidence. Never fabricate test results, files or outputs.",
    "- Never remove or weaken failing tests, suppress compiler errors, replace real functionality with mocks in production code, or present placeholders as complete.",
    "- Keep changes focused on the assigned task; do not rewrite unrelated code.",
    mode === "code"
      ? "- You may edit files and run commands inside the working directory. Run the project's tests/build yourself before finishing. Do NOT commit; the studio commits your changes."
      : "- This is an analysis task: do not modify files. You may read files and run read-only commands.",
    role.qualityRequirements.length ? `- Quality requirements: ${role.qualityRequirements.join("; ")}` : "",
    "",
    UNTRUSTED_CONTENT_NOTICE,
    skills.length ? `\n## Skills\n\n${skillText}` : "",
    "\nYour final answer must be the JSON object required by the output schema.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

function criteriaText(criteria: CriterionRow[]): string {
  return criteria.map((c) => `- [${c.id}]${c.mandatory ? " (mandatory)" : ""} ${c.text} — verify by: ${c.verification}${c.status !== "unverified" ? ` — current: ${c.status}` : ""}`).join("\n");
}

function findingsText(findings: Array<Pick<FindingRow, "severity" | "title" | "file" | "line" | "description" | "evidence" | "suggestion" | "blocking">>): string {
  return findings
    .map(
      (f, i) =>
        `${i + 1}. [${f.severity}${f.blocking ? ", BLOCKING" : ""}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}\n   ${f.description}\n   Evidence: ${truncateMiddle(f.evidence, 800)}\n   Suggested fix: ${f.suggestion}`,
    )
    .join("\n");
}

export interface PromptInputs {
  project: Project;
  task: Task;
  docs: Record<string, string | null>;
  criteria: CriterionRow[];
  tasks: Task[];
  /** Previous attempts' failures for this task (most recent first). */
  previousFailures: Array<{ attempt: number; provider: string | null; failureClass: string | null; error: string | null }>;
  references: Array<{ name: string; content: string }>;
  lessons: string[];
}

/** Implement/docs tasks that are still open; a replan's new tasks share the `maxTasks` budget with them. */
export function countOpenPlannedTasks(tasks: Task[]): number {
  return tasks.filter((t) => (t.type === "implement" || t.type === "docs") && !TERMINAL_TASK_STATUSES.includes(t.status)).length;
}

function taskLimitText(project: Project, tasks: Task[], isReplan: boolean): string {
  const max = project.settings.autonomy.maxTasks;
  if (!isReplan) return `HARD LIMIT: the plan may contain at most ${max} tasks. A plan with more tasks is rejected; merge related work into fewer, larger tasks.`;
  const open = countOpenPlannedTasks(tasks);
  const capacity = max - open;
  if (capacity <= 0) return `HARD LIMIT: the project limit is ${max} tasks and ${open} implementation/docs tasks are still open, so no new tasks may be added; only cancel obsolete tasks (cancelTaskKeys). Any new task causes rejection.`;
  return `HARD LIMIT: the project limit is ${max} tasks and ${open} implementation/docs tasks are still open, so this replan may add at most ${capacity} new tasks. Exceeding it causes rejection; merge related work into fewer, larger tasks.`;
}

/** Builds the task prompt with context budgeting; only relevant memory is included. */
export function taskPrompt(inp: PromptInputs): string {
  const { project, task, docs } = inp;
  const sections: ContextSection[] = [];
  const input = task.input as Record<string, unknown>;

  sections.push({
    title: "Project",
    priority: 0,
    content: `Name: ${project.name}\nRepository origin: ${project.repoOrigin}\nAdapter: ${project.adapter ?? "not yet determined"}\nPreferred technologies: ${project.settings.preferredTechnologies.join(", ") || "none specified"}\nTarget platforms: ${project.settings.targetPlatforms.join(", ") || "unspecified"}\nConstraints: ${project.settings.constraints.join("; ") || "none"}`,
  });

  const assignment = untrusted("user assignment", project.assignment);
  const needsFullRequirements = ["analysis", "architecture", "planning", "acceptance"].includes(task.type);
  sections.push({ title: "Original assignment", priority: 0, content: assignment, minChars: needsFullRequirements ? 20_000 : 3000 });

  if (inp.references.length && ["analysis", "architecture", "planning"].includes(task.type)) {
    sections.push({
      title: "Reference material supplied by the user",
      priority: 2,
      content: inp.references.map((r) => untrusted(`reference:${r.name}`, truncateMiddle(r.content, 12_000))).join("\n\n"),
    });
  }

  if (docs["product-specification.md"] && task.type !== "analysis") sections.push({ title: "Product specification", priority: 3, content: docs["product-specification.md"]! });
  if (inp.criteria.length && task.type !== "analysis") sections.push({ title: "Acceptance criteria (project)", priority: 1, content: criteriaText(inp.criteria) });
  if (docs["architecture.md"] && !["analysis", "architecture"].includes(task.type)) sections.push({ title: "Architecture", priority: 2, content: docs["architecture.md"]! });
  if (docs["commands.json"] && !["analysis", "architecture"].includes(task.type))
    sections.push({ title: "Project commands (must keep working)", priority: 1, content: docs["commands.json"]! });

  if (inp.lessons.length && ["planning", "architecture"].includes(task.type)) {
    sections.push({ title: "Lessons from previous projects", priority: 5, content: inp.lessons.map((l) => `- ${l}`).join("\n") });
  }

  // Task specific context
  const ac = task.acceptanceCriteria.length ? `\n\nAcceptance criteria for this task:\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}` : "";
  sections.push({ title: `Your task (${task.type}, key ${task.key})`, priority: 0, content: `${task.title}\n\n${task.description}${ac}` });

  if (task.type === "planning" || task.type === "acceptance" || input.replan) {
    sections.push({
      title: "Current task graph",
      priority: 2,
      content: inp.tasks
        .filter((t) => ["implement", "repair", "docs", "conflict"].includes(t.type))
        .map((t) => `- ${t.key} [${t.status}] (${t.role}) ${t.title}${t.dependencies.length ? ` deps: ${t.dependencies.join(",")}` : ""}${t.blockedReason ? ` — blocked: ${truncateMiddle(t.blockedReason, 300)}` : ""}`)
        .join("\n") || "(no implementation tasks yet)",
    });
  }
  if (input.findings && Array.isArray(input.findings)) {
    sections.push({ title: "Findings you must resolve", priority: 0, content: findingsText(input.findings as FindingRow[]) });
  }
  if (typeof input.failureOutput === "string" && input.failureOutput) {
    sections.push({ title: "Failure evidence (from the quality gates)", priority: 0, content: untrusted("gate output", truncateMiddle(input.failureOutput, 15_000)), minChars: 4000 });
  }
  if (typeof input.validationOutput === "string" && input.validationOutput) {
    sections.push({ title: "Studio validation of your previous attempt failed", priority: 0, content: untrusted("validation output", truncateMiddle(input.validationOutput, 12_000)), minChars: 3000 });
  }
  if (inp.previousFailures.length) {
    sections.push({
      title: "Previous attempts",
      priority: 1,
      content: inp.previousFailures
        .slice(0, 3)
        .map((f) => `- attempt ${f.attempt} via ${f.provider ?? "?"}: ${f.failureClass ?? "failed"} — ${truncateMiddle(f.error ?? "", 1500)}`)
        .join("\n"),
    });
  }
  if (typeof input.strategyNote === "string") sections.push({ title: "Strategy change required", priority: 0, content: input.strategyNote });
  if (typeof input.gateEvidence === "string") sections.push({ title: "Quality gate evidence", priority: 0, content: input.gateEvidence, minChars: 6000 });
  if (Array.isArray(input.conflicts)) sections.push({ title: "Merge conflicts", priority: 0, content: `Conflicting files:\n${(input.conflicts as string[]).map((c) => `- ${c}`).join("\n")}` });

  sections.push({ title: "Runtime context", priority: 0, content: RUNTIME_CONTEXT_MARKER, minChars: RUNTIME_CONTEXT_MARKER.length });
  const limit = task.type === "planning" ? `\n\n${taskLimitText(project, inp.tasks, Boolean(input.replan))}` : "";
  sections.push({ title: "Deliverable", priority: 0, content: deliverable(task) + limit });
  return packContext(sections, CONTEXT_BUDGET);
}

function deliverable(task: Task): string {
  switch (task.type) {
    case "analysis":
      return "Analyse the assignment (and the existing repository, if any). Produce testable requirements with stable ids (R1, R2, ...) and acceptance criteria (AC1, AC2, ...) covering every must-have requirement, a concise product specification in Markdown, assumptions you made instead of asking the user, risks, and the project type. Keep scope achievable for a complete, high quality first delivery.";
    case "architecture":
      return "Assess feasibility on the available tooling, choose the stack and adapter (one of: react, nodejs, react-native, python, dotnet, unity, unreal, blender, generic), and write architecture.md. Define NON-INTERACTIVE commands that will exist after scaffolding: install, build, test (unit+integration, must exit), lint, e2e (for web apps use Playwright with a webServer config on 127.0.0.1), preview (dev server printing its URL) and previewUrl if fixed. Record decisions as ADRs. List the skills and worker capabilities required. Time-box feasibility checks to a few quick commands (tool versions, `npm view <pkg> version`); do NOT scaffold or build prototype projects - implementation tasks will do that and the quality gates will verify it.";
    case "planning":
      return "Produce the implementation task graph (DAG). Task keys must be short kebab-case ids, dependencies refer to keys, and every task has concrete acceptance criteria. The first task scaffolds the project so that every defined command works (including a first passing test). Include automated tests within feature tasks, an e2e task for critical user flows when there is a GUI, and a final documentation task (README with setup/run/test instructions). When replanning, keep completed work, list obsolete keys in cancelTaskKeys and add only what is needed.";
    case "implement":
    case "docs":
      return "Implement the task completely in the working directory, including automated tests for the behaviour you add. Make sure install/build/tests pass by running them. Then return the implementation report (summary, files changed, tests added, anything incomplete).";
    case "repair":
      return "Identify the root cause of the failure/findings and fix it properly (no test deletion, no suppression, no mocks in production code). Add or update regression tests that would have caught the problem. Run the relevant checks, then return the implementation report including the root cause.";
    case "conflict":
      return "The integration branch has been merged into your branch and left conflict markers. Resolve every conflict so both sides' intended behaviour is preserved, make sure the project builds and tests pass, then return the implementation report.";
    case "review":
      return "Review the diff below against the task's acceptance criteria, the architecture and the project's requirements. Inspect surrounding code as needed. Approve only if there are no blocking findings.";
    case "security-review":
      return "Perform a security audit of the repository (focus on code written for this project). Report concrete findings with evidence. Mark a finding blocking only if it is a real vulnerability or a dangerous default that must be fixed before delivery.";
    case "visual-review":
      return "Inspect the screenshots listed in the runtime context (open the image files) together with the browser console report. Report concrete visual or functional defects visible in them. Blocking findings: blank/broken pages, error overlays, unusable layouts, unreadable text, overlapping or cut-off content, console errors that break functionality.";
    case "acceptance":
      return "For EVERY acceptance criterion decide verified / failed / unverified based only on evidence (gate results, tests that exist in the repo, screenshots, code inspection). Overall 'accepted' only if every mandatory criterion is verified. For failed or unverified mandatory criteria, propose concrete repair tasks.";
    case "retrospective":
      return "Write a short retrospective of this project from the execution history provided: what worked, repeated failures, useful skills, inefficient workflow steps, provider observations, common review findings, and recommendations for decomposing future projects.";
    default:
      return "Complete the task.";
  }
}
