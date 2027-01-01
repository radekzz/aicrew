import { z } from "zod";
import { imageTypeOfName, INPUT_IMAGE_MAX_BYTES, INPUT_IMAGES_MAX_COUNT, INPUT_IMAGES_TOTAL_MAX_BYTES, inputAttachmentNameProblem, isImageAttachmentName, sniffImageType } from "./attachment-names.ts";

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export const TASK_STATUSES = [
  "PENDING",
  "READY",
  "QUEUED",
  "RUNNING",
  "REVIEW_REQUIRED",
  "TESTING",
  "FAILED",
  "RETRYING",
  "BLOCKED",
  "COMPLETED",
  "CANCELLED",
] as const;
export const TaskStatus = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["COMPLETED", "CANCELLED", "BLOCKED"];

export const PROJECT_STATUSES = ["draft", "running", "paused", "completed", "blocked", "cancelled"] as const;
export const ProjectStatus = z.enum(PROJECT_STATUSES);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

export const PHASES = [
  "REQUIREMENTS",
  "ARCHITECTURE",
  "PLANNING",
  "IMPLEMENTATION",
  "QUALITY",
  "REPAIR",
  "ACCEPTANCE",
  "DELIVERY",
  "DONE",
] as const;
export const Phase = z.enum(PHASES);
export type Phase = z.infer<typeof Phase>;

/**
 * Task types. "agent" types are executed by an AI provider on a worker,
 * "system" types are deterministic operations executed by a worker.
 */
export const AGENT_TASK_TYPES = [
  "analysis",
  "architecture",
  "planning",
  "implement",
  "repair",
  "review",
  "conflict",
  "docs",
  "acceptance",
  "security-review",
  "visual-review",
  "retrospective",
  /** Triage of a user input added to a running or finished project (see ProjectInputRecord). */
  "input-triage",
] as const;
export const SYSTEM_TASK_TYPES = ["bootstrap", "integrate", "quality", "deliver", "preview"] as const;
export const TaskType = z.enum([...AGENT_TASK_TYPES, ...SYSTEM_TASK_TYPES]);
export type TaskType = z.infer<typeof TaskType>;
export type AgentTaskType = (typeof AGENT_TASK_TYPES)[number];
export type SystemTaskType = (typeof SYSTEM_TASK_TYPES)[number];
export const isAgentTaskType = (t: string): t is AgentTaskType => (AGENT_TASK_TYPES as readonly string[]).includes(t);

/** How an agent task touches the repository. */
export const ExecutionMode = z.enum(["structured", "code"]);
export type ExecutionMode = z.infer<typeof ExecutionMode>;

export const GATE_STATUSES = ["passed", "failed", "not_applicable", "not_executed", "blocked"] as const;
export const GateStatus = z.enum(GATE_STATUSES);
export type GateStatus = z.infer<typeof GateStatus>;

export const GATE_IDS = [
  "requirements",
  "compilation",
  "build",
  "lint",
  "unit_tests",
  "integration_tests",
  "e2e_tests",
  "code_review",
  "security",
  "documentation",
  "regression",
  "visual",
  "performance",
] as const;
export const GateId = z.enum(GATE_IDS);
export type GateId = z.infer<typeof GateId>;

export const Severity = z.enum(["critical", "major", "minor", "info"]);
export type Severity = z.infer<typeof Severity>;

export const FAILURE_CLASSES = [
  "implementation_bug",
  "requirements_misinterpretation",
  "architecture_defect",
  "integration_conflict",
  "dependency_failure",
  "environment_failure",
  "missing_credentials",
  "provider_failure",
  "rate_limited",
  "infrastructure_failure",
  "test_defect",
  "timeout",
  "cancelled",
  /** The CLI could not find the session it was asked to resume (never a provider outage). */
  "session_not_found",
  "unknown",
] as const;
export const FailureClass = z.enum(FAILURE_CLASSES);
export type FailureClass = z.infer<typeof FailureClass>;

export const ProviderId = z.string().min(1);

// ---------------------------------------------------------------------------
// Project settings and creation input
// ---------------------------------------------------------------------------

export const AutonomySettings = z.object({
  /** Maximum attempts of a single task before it is blocked. */
  maxTaskAttempts: z.number().int().min(1).max(10).default(4),
  /** Maximum review → repair cycles for one implementation task. */
  maxReviewCycles: z.number().int().min(1).max(10).default(3),
  /** Maximum quality-gate → repair cycles for the whole project. */
  maxQualityCycles: z.number().int().min(1).max(20).default(4),
  /** Maximum acceptance → repair cycles. */
  maxAcceptanceCycles: z.number().int().min(1).max(10).default(2),
  /** Hard cap on the number of tasks the planner may create (protects quotas). */
  maxTasks: z.number().int().min(1).max(200).default(24),
  /** Per agent execution timeout. */
  agentTimeoutMinutes: z.number().int().min(1).max(240).default(45),
  /** Operations that require explicit authorization are never pre-authorized. */
  allowNetworkForAgents: z.boolean().default(true),
  /** Run dependency install scripts (npm postinstall etc.) inside the sandbox. */
  allowInstallScripts: z.boolean().default(true),
});
export type AutonomySettings = z.infer<typeof AutonomySettings>;

// ---------------------------------------------------------------------------
// MCP servers (tools for agents; connected/disconnected in the dashboard)
// ---------------------------------------------------------------------------

export const McpServer = z
  .object({
    /** Tool names become mcp__<name>__<tool>: lowercase, no double underscore. */
    name: z.string().regex(/^[a-z0-9](?:[a-z0-9-]|_(?!_)){0,39}$/, "lowercase letters, digits, - and _ (max 40)"),
    description: z.string().max(500).default(""),
    transport: z.enum(["stdio", "http", "sse"]),
    command: z.string().max(500).optional(),
    args: z.array(z.string().max(2000)).max(50).default([]),
    /** Secrets for the server process only (never in the agent's own environment). */
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8000)).default({}),
    url: z.string().max(2000).optional(),
    headers: z.record(z.string().max(200), z.string().max(8000)).default({}),
    /** Connected = offered to agents. New servers start disconnected. */
    enabled: z.boolean().default(false),
    /** stdio servers run inside the OS sandbox (no credential stores, no other projects); false = full user access. */
    sandbox: z.boolean().default(true),
    /** Extra folders a sandboxed stdio server may read (e.g. its own project with node_modules). */
    allowRead: z.array(z.string().max(1000)).max(20).default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.transport === "stdio" && !v.command?.trim()) ctx.addIssue({ code: "custom", path: ["command"], message: "command is required for stdio servers" });
    if (v.transport !== "stdio" && !/^https?:\/\//.test(v.url ?? "")) ctx.addIssue({ code: "custom", path: ["url"], message: "an http(s) URL is required" });
  });
export type McpServer = z.infer<typeof McpServer>;

export const ProjectSettings = z.object({
  preferredTechnologies: z.array(z.string()).default([]),
  targetPlatforms: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  providerPreferences: z.array(ProviderId).default(["claude-code", "codex", "opencode", "ollama"]),
  /** Providers the user explicitly disabled for this project. */
  disabledProviders: z.array(ProviderId).default([]),
  maxParallelTasks: z.number().int().min(1).max(16).default(2),
  autonomy: AutonomySettings.default(AutonomySettings.parse({})),
  /** Optional explicit project adapter id; detected automatically when absent. */
  adapter: z.string().optional(),
  /** Generic adapter commands (user-defined). */
  commands: z
    .object({
      install: z.string().optional(),
      build: z.string().optional(),
      test: z.string().optional(),
      lint: z.string().optional(),
      preview: z.string().optional(),
    })
    .default({}),
  /** Worker pinning (workspace affinity). */
  homeWorkerId: z.string().optional(),
  /** Optional git remote used for distributed synchronisation. */
  gitRemote: z.string().optional(),
  /** MCP servers for this project's agents: omitted = every connected server, [] = none. */
  mcpServers: z.array(z.string()).optional(),
  /** Model per role (e.g. {"documentation":"ollama:qwen2.5-coder:7b"}). */
  modelOverrides: z.record(z.string(), z.string()).default({}),
  /**
   * When true, delivery never updates the user's main branch on its own: the project waits in
   * "awaiting delivery approval" until POST /api/projects/:id/approve-delivery.
   */
  deliveryRequiresApproval: z.boolean().default(false),
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;

export const ReferenceFile = z.object({
  name: z.string(),
  /** Text content for text references, base64 for images. */
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
  mimeType: z.string().optional(),
});
export type ReferenceFile = z.infer<typeof ReferenceFile>;

export const NewProjectInput = z.object({
  name: z.string().min(1).max(120),
  assignment: z.string().min(1).max(50_000),
  /** Existing repository URL to clone, or local directory to import. */
  repositoryUrl: z.string().optional(),
  localPath: z.string().optional(),
  /** New projects only: absolute folder for the new repository (default: <projectsDir>/<slug>). */
  directory: z.string().max(1000).optional(),
  references: z.array(ReferenceFile).default([]),
  settings: ProjectSettings.partial().default({}),
  /** Workflow profile id from `workflows/` (defaults to "standard" when present). */
  workflow: z.string().max(60).optional(),
  autoStart: z.boolean().default(true),
});
export type NewProjectInput = z.infer<typeof NewProjectInput>;

// ---------------------------------------------------------------------------
// User inputs added to an existing project ("Add input")
// ---------------------------------------------------------------------------

export const PROJECT_INPUT_STATUSES = ["pending", "triaging", "applied", "needs_decision", "failed", "superseded"] as const;
export const ProjectInputStatus = z.enum(PROJECT_INPUT_STATUSES);
export type ProjectInputStatus = z.infer<typeof ProjectInputStatus>;

/** Triage decisions, plus "included_in_plan" for inputs a (re)plan already took into account. */
export const PROJECT_INPUT_DECISIONS = ["add_tasks", "update_criteria", "replan", "no_change", "needs_decision", "included_in_plan"] as const;
export const ProjectInputDecision = z.enum(PROJECT_INPUT_DECISIONS);
export type ProjectInputDecision = z.infer<typeof ProjectInputDecision>;

export const INPUT_TEXT_MAX = 20_000;
export const INPUT_ATTACHMENT_MAX_BYTES = 256 * 1024;
export const INPUT_ATTACHMENTS_TOTAL_MAX_BYTES = 1024 * 1024;
export const INPUT_ATTACHMENTS_MAX_COUNT = 20;
/** True when the text looks like binary data decoded as text (NUL bytes, replacement or control characters). */
export function looksBinary(content: string): boolean {
  if (content.includes("\u0000")) return true;
  const sample = content.slice(0, 64 * 1024);
  if (!sample.length) return false;
  let bad = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0xfffd || (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12)) bad++;
  }
  return bad / sample.length > 0.02;
}

export const InputAttachment = z.strictObject({
  name: z.string().min(1).max(120),
  /** Text, or base64 for images. */
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});
export type InputAttachment = z.infer<typeof InputAttachment>;

/** Body of POST /api/projects/:id/inputs. */
export const AddProjectInputRequest = z
  .strictObject({
    text: z.string().trim().min(1).max(INPUT_TEXT_MAX),
    attachments: z.array(InputAttachment).max(INPUT_ATTACHMENTS_MAX_COUNT).default([]),
  })
  .superRefine((v, ctx) => {
    let total = 0;
    let images = 0;
    let imagesTotal = 0;
    const seen = new Set<string>();
    v.attachments.forEach((a, i) => {
      const problem = inputAttachmentNameProblem(a.name);
      if (problem) ctx.addIssue({ code: "custom", path: ["attachments", i, "name"], message: `${a.name}: ${problem}` });
      if (seen.has(a.name.toLowerCase())) ctx.addIssue({ code: "custom", path: ["attachments", i, "name"], message: `${a.name}: duplicate attachment name` });
      seen.add(a.name.toLowerCase());
      const contentIssue = (message: string) => ctx.addIssue({ code: "custom", path: ["attachments", i, "content"], message: `${a.name}: ${message}` });
      if (isImageAttachmentName(a.name)) {
        images++;
        if (a.encoding !== "base64" || a.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(a.content)) return contentIssue("images must be sent as base64 (encoding: \"base64\")");
        const bytes = Buffer.from(a.content, "base64");
        imagesTotal += bytes.length;
        if (bytes.length > INPUT_IMAGE_MAX_BYTES) contentIssue(`larger than ${INPUT_IMAGE_MAX_BYTES / 1024 / 1024} MiB`);
        if (sniffImageType(bytes) !== imageTypeOfName(a.name)) contentIssue("the content is not an image of this type");
        return;
      }
      if (a.encoding !== "utf8") return contentIssue("only images may be sent as base64");
      const size = Buffer.byteLength(a.content, "utf8");
      total += size;
      if (size > INPUT_ATTACHMENT_MAX_BYTES) ctx.addIssue({ code: "custom", path: ["attachments", i, "content"], message: `${a.name}: larger than ${INPUT_ATTACHMENT_MAX_BYTES / 1024} KiB` });
      if (looksBinary(a.content)) ctx.addIssue({ code: "custom", path: ["attachments", i, "content"], message: `${a.name}: binary content is not supported; attach text files or images only` });
    });
    if (total > INPUT_ATTACHMENTS_TOTAL_MAX_BYTES) ctx.addIssue({ code: "custom", path: ["attachments"], message: `attachments total more than ${INPUT_ATTACHMENTS_TOTAL_MAX_BYTES / 1024} KiB` });
    if (images > INPUT_IMAGES_MAX_COUNT) ctx.addIssue({ code: "custom", path: ["attachments"], message: `at most ${INPUT_IMAGES_MAX_COUNT} images per input` });
    if (imagesTotal > INPUT_IMAGES_TOTAL_MAX_BYTES) ctx.addIssue({ code: "custom", path: ["attachments"], message: `images total more than ${INPUT_IMAGES_TOTAL_MAX_BYTES / 1024 / 1024} MiB` });
  });
export type AddProjectInputRequest = z.infer<typeof AddProjectInputRequest>;

/** A stored user input (table project_inputs). */
export interface ProjectInputRecord {
  id: string;
  projectId: string;
  /** 1-based number within the project ("User input <seq>"). */
  seq: number;
  text: string;
  /** Metadata only; contents are in project memory at `path` (text as memory docs, images as files of the memory folder). */
  attachments: Array<{ name: string; size: number; path: string }>;
  status: ProjectInputStatus;
  decision: ProjectInputDecision | null;
  /** Outcome summary (triage summary or why it failed). */
  summary: string | null;
  /** Keys of tasks created because of this input (new tasks, or the replan task). */
  taskKeys: string[];
  triageTaskId: string | null;
  /** The question when status is needs_decision. */
  question: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Agent definitions (configurable roles)
// ---------------------------------------------------------------------------

export const RetryPolicy = z.object({
  maxAttempts: z.number().int().min(1).max(10).default(3),
  backoffSeconds: z.number().int().min(0).default(20),
  backoffMultiplier: z.number().min(1).default(2),
});
export type RetryPolicy = z.infer<typeof RetryPolicy>;

export const AgentDefinition = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  role: z.string(),
  category: z.enum(["management", "engineering", "quality", "custom"]).default("custom"),
  responsibilities: z.array(z.string()).default([]),
  instructions: z.string().default(""),
  skills: z.array(z.string()).default([]),
  allowedTools: z.array(z.string()).default([]),
  requiredCapabilities: z.array(z.string()).default([]),
  preferredProviders: z.array(ProviderId).default([]),
  /** "complex" tasks are never routed to small local models. */
  complexity: z.enum(["light", "standard", "complex"]).default("standard"),
  inputSchema: z.string().optional(),
  outputSchema: z.string().optional(),
  qualityRequirements: z.array(z.string()).default([]),
  resourceLimits: z
    .object({ timeoutMinutes: z.number().int().optional(), memoryMB: z.number().int().optional() })
    .default({}),
  retryPolicy: RetryPolicy.default(RetryPolicy.parse({})),
  version: z.string().default("1"),
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

export const WorkerResources = z.object({
  cpuCount: z.number(),
  loadAvg1: z.number(),
  cpuPercent: z.number().optional(),
  memoryTotalMB: z.number(),
  memoryFreeMB: z.number(),
  diskFreeGB: z.number().optional(),
  diskTotalGB: z.number().optional(),
  onBattery: z.boolean().optional(),
  batteryPercent: z.number().optional(),
  processRssMB: z.number().optional(),
});
export type WorkerResources = z.infer<typeof WorkerResources>;

export const ProviderStatus = z.object({
  id: ProviderId,
  installed: z.boolean(),
  authenticated: z.enum(["yes", "no", "unknown"]),
  available: z.boolean(),
  version: z.string().optional(),
  reason: z.string().optional(),
  models: z.array(z.string()).optional(),
  cooldownUntil: z.number().optional(),
  /** When the worker last checked this provider (ms epoch). */
  checkedAt: z.number().optional(),
  /** Routing-relevant capabilities reported by the provider implementation. */
  traits: z
    .object({ codeEditing: z.boolean(), structured: z.boolean(), maxComplexity: z.number().int().min(1).max(3), vision: z.boolean() })
    .optional(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

/** Upper bounds of a worker's concurrency limit and light slots (a lease asks for at most their sum). */
export const MAX_WORKER_CONCURRENCY = 32;
export const MAX_LIGHT_SLOTS = 8;
export const MAX_LEASE_SLOTS = MAX_WORKER_CONCURRENCY + MAX_LIGHT_SLOTS;

export const WorkerRegistration = z.object({
  workerId: z.string().min(1).max(80).regex(/^[A-Za-z0-9._-]+$/),
  name: z.string().optional(),
  platform: z.string(),
  architecture: z.string(),
  memoryGB: z.number(),
  capabilities: z.array(z.string()),
  maxConcurrentAgents: z.number().int().min(1).max(MAX_WORKER_CONCURRENCY),
  /**
   * Light slots: short structured tasks (input triage, replans) this worker may run on top of
   * maxConcurrentAgents (0 disables). Optional: workers that predate it get the default (1).
   */
  lightSlots: z.number().int().min(0).max(MAX_LIGHT_SLOTS).optional(),
  providers: z.array(ProviderStatus),
  workspacesDir: z.string(),
  version: z.string().optional(),
  priority: z.number().int().default(0),
  /** Availability windows, e.g. [{days:[1,2,3,4,5], from:"18:00", to:"08:00"}]. Empty = always. */
  schedule: z
    .array(z.object({ days: z.array(z.number().int().min(0).max(6)), from: z.string(), to: z.string() }))
    .default([]),
  resources: WorkerResources.optional(),
});
export type WorkerRegistration = z.infer<typeof WorkerRegistration>;

export const Heartbeat = z.object({
  workerId: z.string(),
  resources: WorkerResources,
  providers: z.array(ProviderStatus).optional(),
  runningExecutions: z.array(z.string()),
  draining: z.boolean().default(false),
});
export type Heartbeat = z.infer<typeof Heartbeat>;

// ---------------------------------------------------------------------------
// Findings, gates, artifacts
// ---------------------------------------------------------------------------

export const Finding = z.object({
  severity: Severity,
  file: z.string().nullable(),
  line: z.number().int().nullable(),
  title: z.string(),
  description: z.string(),
  evidence: z.string(),
  suggestion: z.string(),
  blocking: z.boolean(),
});
export type Finding = z.infer<typeof Finding>;

export const GateResult = z.object({
  gate: GateId,
  status: GateStatus,
  summary: z.string(),
  command: z.string().optional(),
  durationMs: z.number().optional(),
  output: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type GateResult = z.infer<typeof GateResult>;

export const ArtifactRef = z.object({
  kind: z.enum(["screenshot", "report", "build", "log", "recording", "document", "other"]),
  name: z.string(),
  /** Path on the worker that produced the artifact. */
  workerPath: z.string(),
  /** Set when the artifact was uploaded to the control plane. */
  uploaded: z.boolean().default(false),
  sizeBytes: z.number().optional(),
  mimeType: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRef>;

export const CommandOutcome = z.object({
  command: z.string(),
  cwd: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
  output: z.string(),
  timedOut: z.boolean().default(false),
  sandboxed: z.boolean().default(false),
});
export type CommandOutcome = z.infer<typeof CommandOutcome>;

// ---------------------------------------------------------------------------
// Task payload exchanged between control plane and workers
// ---------------------------------------------------------------------------

export const ProjectRef = z.object({
  id: z.string(),
  name: z.string(),
  repoPath: z.string().nullable(),
  /** "new" repo created by the studio, or "imported" user repository. */
  repoOrigin: z.enum(["new", "imported", "cloned"]),
  sourcePath: z.string().nullable(),
  repositoryUrl: z.string().nullable(),
  gitRemote: z.string().nullable(),
  integrationBranch: z.string(),
  adapter: z.string().nullable(),
  commands: ProjectSettings.shape.commands,
  autonomy: AutonomySettings,
});
export type ProjectRef = z.infer<typeof ProjectRef>;

export const LeasedTask = z.object({
  executionId: z.string(),
  leaseToken: z.string(),
  leaseExpiresAt: z.number(),
  task: z.object({
    id: z.string(),
    key: z.string(),
    type: TaskType,
    title: z.string(),
    description: z.string(),
    role: z.string().nullable(),
    attempt: z.number().int(),
    branch: z.string().nullable(),
    baseBranch: z.string().nullable(),
    input: z.record(z.string(), z.unknown()),
  }),
  project: ProjectRef,
  /** Folders of other projects and the projects root: hidden from this task's agents and commands. */
  protectedPaths: z.array(z.string()).default([]),
  /** Fully assembled prompt for agent tasks (context budgeted by the control plane). */
  agent: z
    .object({
      provider: ProviderId,
      model: z.string().nullable(),
      mode: ExecutionMode,
      systemPrompt: z.string(),
      prompt: z.string(),
      outputSchema: z.record(z.string(), z.unknown()).nullable(),
      timeoutMs: z.number().int(),
      allowNetwork: z.boolean(),
      resumeSessionId: z.string().nullable(),
      /** Names of connected MCP servers the agent may use (resolved from the worker's mcp.json). */
      mcpServers: z.array(z.string()).default([]),
      /** Images of user inputs this agent should see; the worker downloads them into the worktree. */
      inputImages: z.array(z.object({ seq: z.number().int(), name: z.string() })).default([]),
    })
    .nullable(),
});
export type LeasedTask = z.infer<typeof LeasedTask>;

export const ExecutionCompletion = z.object({
  leaseToken: z.string(),
  status: z.enum(["succeeded", "failed", "cancelled"]),
  failureClass: FailureClass.nullable().default(null),
  error: z.string().nullable().default(null),
  /** Structured output (agent structured mode) or system task result. */
  output: z.record(z.string(), z.unknown()).nullable().default(null),
  summary: z.string().nullable().default(null),
  sessionId: z.string().nullable().default(null),
  commit: z.string().nullable().default(null),
  diffStat: z.string().nullable().default(null),
  commands: z.array(CommandOutcome).default([]),
  gates: z.array(GateResult).default([]),
  artifacts: z.array(ArtifactRef).default([]),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      cachedInputTokens: z.number().optional(),
      reportedCostUsd: z.number().optional(),
      durationApiMs: z.number().optional(),
    })
    .nullable()
    .default(null),
  provider: z.string().nullable().default(null),
  retryAfterMs: z.number().nullable().default(null),
});
export type ExecutionCompletion = z.infer<typeof ExecutionCompletion>;

export const LogChunk = z.object({
  leaseToken: z.string(),
  entries: z.array(
    z.object({ ts: z.number(), stream: z.enum(["stdout", "stderr", "system", "tool"]), text: z.string() }),
  ),
});
export type LogChunk = z.infer<typeof LogChunk>;
