import { isImageAttachmentName, isStudioVerifiedAdapter, packContext, TASK_PRIORITY, truncateMiddle, TERMINAL_TASK_STATUSES, WORKER_CAPABILITIES, type AgentDefinition, type ContextSection } from "@aicrew/shared";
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
  /** User inputs added after the assignment ("Add input"), oldest first. */
  userInputs?: PromptUserInput[];
}

export interface PromptUserInput {
  seq: number;
  createdAt: number;
  text: string;
  status: string;
  decision: string | null;
  summary: string | null;
  question: string | null;
  /** `image` is set for images: "provided" = the worker hands the file to this agent. Their content is empty. */
  attachments: Array<{ name: string; content: string; image?: "provided" | "omitted" }>;
}

/** Most images of user inputs one agent gets (each one costs context). */
export const INPUT_IMAGES_PER_AGENT = 10;

/** Images of the user inputs for a task: those of the input being triaged first, then the newest inputs'. */
export function selectInputImages(inputs: Array<{ seq: number; attachments: Array<{ name: string }> }>, task: Task): Array<{ seq: number; name: string }> {
  const first = task.type === "input-triage" ? Number(task.input.inputSeq) : null;
  return [...inputs]
    .sort((a, b) => Number(b.seq === first) - Number(a.seq === first) || b.seq - a.seq)
    .flatMap((i) => i.attachments.filter((a) => isImageAttachmentName(a.name)).map((a) => ({ seq: i.seq, name: a.name })))
    .slice(0, INPUT_IMAGES_PER_AGENT);
}

function imageLine(seq: number, a: { name: string; image?: "provided" | "omitted" }): string {
  return a.image === "provided"
    ? `Image ${a.name}: look at the file input-${seq}/${a.name} listed in the runtime context under "Images attached to user inputs"`
    : `Image ${a.name} (not provided to this task: only the ${INPUT_IMAGES_PER_AGENT} most relevant images are)`;
}

/** Character budget of the user-inputs section; the newest inputs are kept first. */
export const USER_INPUTS_BUDGET = 16_000;

/**
 * The user inputs for an agent prompt, newest first, within `budget` characters. Older inputs that do
 * not fit are listed by number only (their full text stays in project memory: requirements.md, inputs.md).
 */
export function userInputsText(inputs: PromptUserInput[], budget = USER_INPUTS_BUDGET, attachmentChars = 4000): string {
  const out: string[] = [];
  let used = 0;
  const omitted: number[] = [];
  for (const i of [...inputs].sort((a, b) => b.seq - a.seq)) {
    const state = `${i.status}${i.decision ? `, ${i.decision}` : ""}${i.summary ? `: ${truncateMiddle(i.summary, 300)}` : ""}${i.question ? ` (question asked: ${truncateMiddle(i.question, 300)})` : ""}`;
    // Content is truncated BEFORE it is wrapped, so a cut never goes through the untrusted-data tags.
    const build = (textMax: number, attMax: number) => {
      const atts = i.attachments
        .map((a) => (a.image ? imageLine(i.seq, a) : attMax > 0 ? `Attachment ${a.name}:\n${untrusted(`input-${i.seq}:${a.name}`, truncateMiddle(a.content, attMax))}` : `Attachment ${a.name} (omitted for length; in project memory)`))
        .join("\n\n");
      return `### User input ${i.seq} (${new Date(i.createdAt).toISOString()}) [${state}]\n${untrusted(`user input ${i.seq}`, truncateMiddle(i.text, textMax))}${atts ? `\n\n${atts}` : ""}`;
    };
    const left = budget - used;
    if (left < 600) {
      omitted.push(i.seq);
      continue;
    }
    let block = build(i.text.length, attachmentChars);
    if (block.length > left) block = build(i.text.length, 0);
    if (block.length > left) block = build(Math.max(200, i.text.length - (block.length - left)), 0);
    if (block.length > left) {
      omitted.push(i.seq);
      continue;
    }
    out.push(block);
    used += block.length + 2;
  }
  if (omitted.length) out.push(`(Older inputs ${omitted.sort((a, b) => a - b).map((n) => `#${n}`).join(", ")} are omitted here for length; they are in requirements.md and inputs.md of the project memory.)`);
  return out.join("\n\n");
}

/**
 * A planning task revises an existing plan only when it is marked as a replan AND some plan was
 * already applied. A Replan of a project whose first plan never completed is an initial plan.
 */
export function isEffectiveReplan(task: Task, tasks: Task[]): boolean {
  return Boolean(task.input.replan) && tasks.some((t) => t.type === "planning" && t.status === "COMPLETED" && t.id !== task.id);
}

/**
 * Unfinished tasks a replan KEEPS: work approved by review that is waiting for or in integration
 * (status TESTING; its merge may already have happened) and its live helper tasks (integrate, conflict).
 * They finish normally; a replan must neither cancel nor redo them.
 */
export function keptOnReplan(tasks: Task[]): Task[] {
  const targets = new Set(tasks.filter((t) => ["implement", "docs", "repair"].includes(t.type) && t.status === "TESTING").map((t) => t.id));
  return tasks.filter((t) => targets.has(t.id) || (!TERMINAL_TASK_STATUSES.includes(t.status) && targets.has(String(t.input.targetTaskId ?? ""))));
}

/** Ids of the kept work tasks themselves (not their integrate/conflict helpers). */
export function keptTargetIds(tasks: Task[]): string[] {
  return keptOnReplan(tasks)
    .filter((t) => t.type !== "integrate" && t.type !== "conflict")
    .map((t) => t.id);
}

/**
 * The kept set of a replan. Once the planner has been shown its kept list, the target ids are frozen
 * in the replan task's input (`keptTargets`): those targets and every task working on them (review,
 * repair, conflict, integrate; whatever their status) stay, even if the chain moved on meanwhile
 * (e.g. a merge conflict sent the target back to review). Without a frozen list: the live kept set.
 */
export function keptChain(tasks: Task[], replanTask: Task | null): Task[] {
  const frozen = replanTask && Array.isArray(replanTask.input.keptTargets) ? new Set(replanTask.input.keptTargets as string[]) : null;
  if (!frozen) return keptOnReplan(tasks);
  return tasks.filter((t) => frozen.has(t.id) || frozen.has(String(t.input.targetTaskId ?? "")));
}

/** The priority scale of agent-planned tasks (planner and input triage); the engine clamps to it. */
const PRIORITY_RULE = `\`priority\` is the relative importance on a scale of ${TASK_PRIORITY.min}-${TASK_PRIORITY.max} (higher runs first, values outside are clamped): ${TASK_PRIORITY.userRequested} = do first (foundation work everything else needs, or explicitly requested by the user), ${TASK_PRIORITY.normal} = normal, ${TASK_PRIORITY.low} = nice-to-have. Dependencies already order the work; use priority only to rank independent tasks.`;

function taskLimitText(project: Project, isReplan: boolean, tasks: Task[], replanTask: Task): string {
  const max = project.settings.autonomy.maxTasks;
  const limit = `HARD LIMIT: the plan may contain at most ${max} tasks. A plan with more tasks is rejected; merge related work into fewer, larger tasks.`;
  if (!isReplan) return limit;
  // Exactly the frozen list the engine will keep (see keptChain).
  const keptIds = Array.isArray(replanTask.input.keptTargets) ? (replanTask.input.keptTargets as string[]) : keptTargetIds(tasks);
  const kept = tasks.filter((t) => keptIds.includes(t.id)).map((t) => t.key);
  return [
    "REPLAN RULES: when this plan is applied, EVERY unfinished task in the current task graph (open, running, in review or blocked) is cancelled and replaced by the tasks of your plan. COMPLETED tasks stay done, and so do tasks approved by review that are being merged (status TESTING); treat both as finished.",
    kept.length ? `Kept (approved, being merged; treat as COMPLETED): ${kept.join(", ")}.` : "",
    "Your plan must therefore contain ALL remaining work, including documentation unless a documentation task is already COMPLETED. Do not plan completed or kept work again and do not reuse their keys; dependencies may point to them.",
    "cancelTaskKeys is ignored (return an empty list). An empty plan means no work remains besides documentation (a documentation task is added automatically when none is completed).",
    `${limit} (The limit counts only your new tasks: all unfinished tasks are replaced.)`,
  ]
    .filter(Boolean)
    .join("\n");
}

function triageLimitText(project: Project, tasks: Task[]): string {
  const max = project.settings.autonomy.maxTasks;
  const open = tasks.filter((t) => (t.type === "implement" || t.type === "docs") && t.status !== "COMPLETED" && t.status !== "CANCELLED").length;
  return `HARD LIMIT: unfinished planned tasks plus the tasks you add may not exceed ${max} (currently ${open} unfinished, so at most ${Math.max(0, max - open)} new task(s)). Adding more fails the triage; the user then has to raise maxTasks.`;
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

  const userInputs = inp.userInputs ?? [];
  if (userInputs.length) {
    // Budgeted here (newest first) and never truncated further by packContext.
    const content = userInputsText(userInputs);
    sections.push({
      title: "User inputs added after the assignment (newest first; where they conflict, newer inputs take precedence over older ones and over the original assignment)",
      priority: 0,
      content,
      minChars: content.length,
    });
  }
  if (task.type === "input-triage") {
    const mine = userInputs.find((u) => u.seq === Number(input.inputSeq));
    if (mine) {
      sections.push({
        title: "User input to triage",
        priority: 0,
        content: `User input #${mine.seq}:\n${untrusted(`user input ${mine.seq}`, mine.text)}${mine.attachments.map((a) => a.image ? `\n\n${imageLine(mine.seq, a)}` : `\n\nAttachment ${a.name}:\n${untrusted(`input-${mine.seq}:${a.name}`, truncateMiddle(a.content, 20_000))}`).join("")}`,
        minChars: 8000,
      });
    }
  }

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

  if (task.type === "planning" || task.type === "acceptance" || task.type === "input-triage" || input.replan) {
    const triage = task.type === "input-triage";
    sections.push({
      title: "Current task graph",
      priority: triage ? 1 : 2,
      content: inp.tasks
        .filter((t) => ["implement", "repair", "docs", "conflict"].includes(t.type))
        .map(
          (t) =>
            `- ${t.key} [${t.status}] (${t.role}) ${t.title}${t.dependencies.length ? ` deps: ${t.dependencies.join(",")}` : ""}${t.blockedReason ? ` — blocked: ${truncateMiddle(t.blockedReason, 300)}` : ""}${
              triage && t.acceptanceCriteria.length && !["COMPLETED", "CANCELLED"].includes(t.status) ? `\n  criteria: ${truncateMiddle(t.acceptanceCriteria.join(" | "), 600)}` : ""
            }`,
        )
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
  // Side effects of the last studio validation of the branch (the target's, for helper tasks).
  const branchOwner = input.targetTaskId ? inp.tasks.find((t) => t.id === input.targetTaskId) : task;
  const studioWarnings = branchOwner?.input.studioWarnings;
  if (typeof studioWarnings === "string" && studioWarnings && ["implement", "docs", "repair", "conflict", "review"].includes(task.type)) {
    sections.push({
      title: "Studio validation warnings for this branch",
      priority: 0,
      content: `${
        task.type === "review"
          ? "These warnings are informational. You may report a blocking finding ONLY for files under \"Companion files missing from the branch\" whose required content is given there, when the branch still does not commit them and nothing on the branch, in its documentation or in the implementer's notes explains that they are intentionally not committed. Never report a finding (blocking or not) for \"Tracked files rewritten by the validation\": the studio restores them and they cannot be fixed by review."
          : "Companion files missing from the branch: commit them with the generated content shown if they belong in the repository (or explain in your notes why they intentionally are not committed). Tracked files rewritten by the validation: commit the rewritten form (diff shown) only if it is the intended canonical form of the file; otherwise leave the file as it is."
      }\n\n${untrusted("studio validation warnings", truncateMiddle(studioWarnings, 16_000))}`,
      minChars: 2000,
    });
  }
  if (typeof input.combinationFailure === "string" && input.combinationFailure) {
    sections.push({ title: "Studio validation of your branch combined with the integration branch failed", priority: 0, content: untrusted("validation output", truncateMiddle(input.combinationFailure, 12_000)), minChars: 3000 });
  }
  if (Array.isArray(input.conflicts)) sections.push({ title: "Merge conflicts", priority: 0, content: `Conflicting files:\n${(input.conflicts as string[]).map((c) => `- ${c}`).join("\n")}` });

  sections.push({ title: "Runtime context", priority: 0, content: RUNTIME_CONTEXT_MARKER, minChars: RUNTIME_CONTEXT_MARKER.length });
  const replan = task.type === "planning" && isEffectiveReplan(task, inp.tasks);
  const initialNote = task.type === "planning" && input.replan && !replan ? "\n\nNo plan has been applied to this project yet: produce the complete initial plan (not a revision)." : "";
  const limit = task.type === "planning" ? `${initialNote}\n\n${taskLimitText(project, replan, inp.tasks, task)}` : task.type === "input-triage" ? `\n\n${triageLimitText(project, inp.tasks)}` : "";
  const code = ["implement", "docs", "repair", "conflict"].includes(task.type);
  const reportRule = code
    ? "\n\nReport fields: `incomplete` lists only work you did NOT finish (it fails the attempt). Checks you could not run yourself go into `verificationPending` instead; the studio runs the project's checks independently after your turn. `needsUserDecision` lists, one question each, findings or requirements you cannot resolve without a decision by the user (e.g. two requirements contradict, or a finding asks for something the assignment forbids); leave it empty otherwise. A non-empty list stops the task and asks the user, so never use it for work you could do yourself."
    : "";
  const gitRule = GIT_RULE_TYPES.includes(task.type) ? `\n\n${STUDIO_GIT_RULE}` : "";
  sections.push({ title: "Deliverable", priority: 0, content: deliverable(task) + limit + reportRule + gitRule + (code ? studioToolingNote(project.adapter) : REVIEW_TYPES.includes(task.type) ? reviewToolingNote(project.adapter) : "") });
  return packContext(sections, CONTEXT_BUDGET);
}

/** Studio git mechanics are not the user's history: applies to analysis, planning, implementation and every review. */
export const STUDIO_GIT_RULE =
  "The studio's own commits on studio/* branches are infrastructure. User instructions about commits, pushes or git history refer to the user's own branches (main) and remotes, which the studio changes only at delivery. Never write acceptance criteria about studio branch history and never report studio commits as findings.";

const GIT_RULE_TYPES: string[] = ["analysis", "architecture", "planning", "input-triage", "implement", "docs", "repair", "conflict", "review", "security-review", "visual-review", "acceptance"];

/** Capabilities are matched exactly against what workers report; prose makes tasks unschedulable. */
const CAPABILITY_RULE = `requiredCapabilities must contain ONLY tokens from this worker capability vocabulary: ${WORKER_CAPABILITIES.join(", ")}. Use the bare token (e.g. "unity", not "Unity 6000.3 editor at /Applications/..."); put versions, paths and licences in the text instead. Network access, a shell, documentation or image review are NOT capabilities; leave requiredCapabilities empty when no special tool is needed.`;

const TOOL_NAMES: Record<string, string> = { unity: "Unity editor", unreal: "Unreal Editor", blender: "Blender" };

/** Engine projects: the tool cannot start inside the agent's sandbox; the studio runs it instead. */
export function studioToolingNote(adapter: string | null): string {
  if (!isStudioVerifiedAdapter(adapter)) return "";
  const tool = TOOL_NAMES[adapter as string] ?? adapter;
  return [
    "",
    "",
    `ENGINE TOOLING: the ${tool} cannot run inside your sandbox (its preference, licence and cache folders are read-only there). Do NOT try to start it or a built player/game (also not through project scripts such as e2e or build scripts), and do not work around the sandbox.`,
    `After your turn the studio itself runs the project's defined install, build, test, lint and e2e commands with the ${tool} outside your sandbox. If any fails, you get its output on the next attempt ("Studio validation of your previous attempt failed") and fix the cause.`,
    "Write the code, tests and scripts so these commands work; you may run tooling that does not need the engine. List the engine checks you could not run in `verificationPending`, NOT in `incomplete`.",
  ].join("\n");
}

const REVIEW_TYPES: string[] = ["review", "security-review", "visual-review", "acceptance"];

/** Reviewers of engine projects read the studio's results; a player started in their sandbox only hangs. */
export function reviewToolingNote(adapter: string | null): string {
  if (!isStudioVerifiedAdapter(adapter)) return "";
  const tool = TOOL_NAMES[adapter as string] ?? adapter;
  return `\n\nENGINE TOOLING: the ${tool} and built players/games cannot run inside your sandbox. Do NOT start them, also not through project scripts (e2e, build, test). The studio runs the build, tests and e2e itself; judge them by its results and logs, and name what stays unverified.`;
}

function deliverable(task: Task): string {
  switch (task.type) {
    case "analysis":
      return "Analyse the assignment (and the existing repository, if any). Produce testable requirements with stable ids (R1, R2, ...) and acceptance criteria (AC1, AC2, ...) covering every must-have requirement, a concise product specification in Markdown, assumptions you made instead of asking the user, risks, and the project type. Keep scope achievable for a complete, high quality first delivery. Set `deliveryRequiresApproval` to true when the assignment asks not to commit, not to push or not to change the main branch until the user says so (the studio then leaves main untouched until the user approves delivery), and state it in the assumptions; such an instruction is NOT an acceptance criterion.";
    case "architecture":
      return `Assess feasibility on the available tooling, choose the stack and adapter (one of: react, nodejs, react-native, python, dotnet, unity, unreal, blender, generic), and write architecture.md. Define NON-INTERACTIVE commands that will exist after scaffolding: install, build, test (unit+integration, must exit), lint, e2e (for web apps use Playwright with a webServer config on 127.0.0.1), preview (dev server printing its URL) and previewUrl if fixed. Record decisions as ADRs. List the skills and worker capabilities required. ${CAPABILITY_RULE} Time-box feasibility checks to a few quick commands (tool versions, \`npm view <pkg> version\`); do NOT scaffold or build prototype projects - implementation tasks will do that and the quality gates will verify it.`;
    case "planning":
      return `Produce the implementation task graph (DAG). Task keys must be unique short kebab-case ids; dependencies may refer only to keys in your plan or to keys of COMPLETED tasks; every task has concrete acceptance criteria. The first task scaffolds the project so that every defined command works (including a first passing test). Include automated tests within feature tasks, an e2e task for critical user flows when there is a GUI, and a final documentation task (README with setup/run/test instructions). ${PRIORITY_RULE} ${CAPABILITY_RULE} The same applies to customRoles.`;
    case "implement":
    case "docs":
      return "Implement the task completely in the working directory, including automated tests for the behaviour you add. Make sure install/build/tests pass by running them. Then return the implementation report (summary, files changed, tests added, anything incomplete).";
    case "repair":
      return "Identify the root cause of the failure/findings and fix it properly (no test deletion, no suppression, no mocks in production code). Add or update regression tests that would have caught the problem. Run the relevant checks, then return the implementation report including the root cause.";
    case "conflict":
      return "The integration branch has been merged into your branch. Either it left conflict markers, or it merged cleanly but the combined result fails the studio's validation (see the validation output). Resolve every conflict and fix the combined code so both sides' intended behaviour is preserved, make sure the project builds and tests pass, then return the implementation report.";
    case "review":
      return "Review the diff below against the task's acceptance criteria, the architecture and the project's requirements. Inspect surrounding code as needed. Approve only if there are no blocking findings.";
    case "security-review":
      return "Perform a security audit of the repository (focus on code written for this project). Report concrete findings with evidence. Mark a finding blocking only if it is a real vulnerability or a dangerous default that must be fixed before delivery.";
    case "visual-review":
      return "Inspect the screenshots listed in the runtime context (open the image files) together with the browser console report. Report concrete visual or functional defects visible in them. Blocking findings: blank/broken pages, error overlays, unusable layouts, unreadable text, overlapping or cut-off content, console errors that break functionality.";
    case "acceptance":
      return "For EVERY acceptance criterion decide verified / failed / unverified based only on evidence (gate results, tests that exist in the repo, screenshots, code inspection). Overall 'accepted' only if every mandatory criterion is verified. For failed or unverified mandatory criteria, propose concrete repair tasks.";
    case "input-triage":
      return [
        "The user added a new input to this project while (or after) the crew worked on it. Decide how the crew reacts, WITHOUT discarding valid work. Choose exactly one `decision`:",
        `- \`add_tasks\`: new work is needed on top of the current plan. Put the new tasks in \`tasks\` (same shape and rules as planner tasks: unique new short kebab-case keys, never the key of an existing task; \`dependsOn\` only new keys or existing tasks that are not cancelled; concrete acceptance criteria). Existing tasks keep running. You may also fill \`criteria\`. ${PRIORITY_RULE} The new tasks implement the user's own request: the studio raises their priority to at least ${TASK_PRIORITY.userRequested} and at least the highest priority of the unfinished planned tasks, so they are not scheduled behind work planned earlier.`,
        "- `update_criteria`: only acceptance criteria change. In `criteria.project` add/update/remove project criteria (update/remove need the existing id, e.g. AC3; for add use id null); in `criteria.tasks` give the complete new criteria list of tasks that are NOT completed (completed or running tasks are never changed).",
        "- `replan`: the input changes direction so much that the unfinished work must be planned again (this cancels ALL unfinished tasks; use it only when add_tasks/update_criteria cannot express the change).",
        "- `no_change`: the input is already satisfied by the plan or needs nothing (explain why in `summary`).",
        "- `needs_decision`: the input cannot be applied without a decision only the user can make (e.g. it contradicts an earlier requirement and both readings are plausible). Put ONE clear question in `question`; the user answers by adding another input. Never use it for decisions you can make yourself.",
        "`summary` explains your decision for the user in one to three sentences. Set unused fields to null. Earlier inputs and their outcomes are listed under the user inputs; an input answering an earlier question takes that question into account.",
        CAPABILITY_RULE,
      ].join("\n");
    case "retrospective":
      return "Write a short retrospective of this project from the execution history provided: what worked, repeated failures, useful skills, inefficient workflow steps, provider observations, common review findings, and recommendations for decomposing future projects.";
    default:
      return "Complete the task.";
  }
}
