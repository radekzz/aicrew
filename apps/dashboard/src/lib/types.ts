// Mirrors of the control-plane row types (packages/persistence/src/store.ts) and
// enums (packages/shared/src/schemas.ts). Duplicated on purpose: the dashboard is
// a browser bundle and must not import Node-only backend modules.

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
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PROJECT_STATUSES = ["draft", "running", "paused", "completed", "blocked", "cancelled"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const PHASES = ["REQUIREMENTS", "ARCHITECTURE", "PLANNING", "IMPLEMENTATION", "QUALITY", "REPAIR", "ACCEPTANCE", "DELIVERY", "DONE"] as const;
export type Phase = (typeof PHASES)[number];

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
export type GateStatus = "passed" | "failed" | "not_applicable" | "not_executed" | "blocked";

export const KNOWN_PROVIDERS = ["claude-code", "codex", "opencode", "ollama"] as const;

export interface AutonomySettings {
  maxTaskAttempts: number;
  maxReviewCycles: number;
  maxQualityCycles: number;
  maxAcceptanceCycles: number;
  maxTasks: number;
  agentTimeoutMinutes: number;
  allowNetworkForAgents: boolean;
  allowInstallScripts: boolean;
}

export interface ProjectSettings {
  preferredTechnologies: string[];
  targetPlatforms: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  providerPreferences: string[];
  disabledProviders: string[];
  maxParallelTasks: number;
  autonomy: AutonomySettings;
  adapter?: string;
  commands: { install?: string; build?: string; test?: string; lint?: string; preview?: string };
  homeWorkerId?: string;
  gitRemote?: string;
  modelOverrides: Record<string, string>;
  /** MCP servers for this project: omitted = every connected server. */
  mcpServers?: string[];
  /** Delivery leaves main unchanged until the user approves it. */
  deliveryRequiresApproval?: boolean;
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  assignment: string;
  description: string | null;
  status: ProjectStatus;
  phase: Phase;
  settings: ProjectSettings;
  repoOrigin: "new" | "imported" | "cloned";
  sourcePath: string | null;
  repositoryUrl: string | null;
  repoPath: string | null;
  homeWorkerId: string | null;
  adapter: string | null;
  commands: Record<string, string | null>;
  counters: { qualityCycles?: number; acceptanceCycles?: number; replans?: number; fingerprints?: Record<string, number>; awaitingDeliveryApproval?: number; deliveryApprovedAt?: number };
  blocker: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ProjectSummary extends Project {
  taskCounts: Record<string, number>;
  progress: number;
  workTotal: number;
  workDone: number;
  failedTasks: number;
  gates: Array<{ gate: string; status: GateStatus }>;
  artifactCount: number;
  running: number;
}

export interface Task {
  id: string;
  projectId: string;
  key: string;
  type: string;
  title: string;
  description: string;
  role: string | null;
  status: TaskStatus;
  priority: number;
  acceptanceCriteria: string[];
  dependencies: string[];
  requiredCaps: string[];
  preferredProvider: string | null;
  complexity: "light" | "standard" | "complex";
  skills: string[];
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  validation: Record<string, unknown> | null;
  branch: string | null;
  baseBranch: string | null;
  workspace: string | null;
  parentTaskId: string | null;
  cycle: number;
  attempts: number;
  infraInterruptions: number;
  reviewCycles: number;
  maxAttempts: number;
  lastProvider: string | null;
  lastFingerprint: string | null;
  blockedReason: string | null;
  notBefore: number;
  leaseWorkerId: string | null;
  leaseExecutionId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  commitSha: string | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export type ExecutionStatus = "running" | "succeeded" | "failed" | "cancelled" | "lost";

export interface Execution {
  id: string;
  taskId: string;
  projectId: string;
  workerId: string;
  provider: string | null;
  model: string | null;
  role: string | null;
  taskType: string;
  attempt: number;
  status: ExecutionStatus;
  failureClass: string | null;
  fingerprint: string | null;
  error: string | null;
  summary: string | null;
  sessionId: string | null;
  usage: Record<string, number> | null;
  queuedAt: number;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
}

export interface ProviderStatus {
  id: string;
  installed: boolean;
  authenticated: "yes" | "no" | "unknown";
  available: boolean;
  version?: string;
  reason?: string;
  models?: string[];
  cooldownUntil?: number;
  /** When the worker last checked this provider. */
  checkedAt?: number;
}

export interface WorkerResources {
  cpuCount: number;
  loadAvg1: number;
  cpuPercent?: number;
  memoryTotalMB: number;
  memoryFreeMB: number;
  diskFreeGB?: number;
  diskTotalGB?: number;
  onBattery?: boolean;
  batteryPercent?: number;
  processRssMB?: number;
}

export interface Worker {
  id: string;
  name: string | null;
  platform: string;
  architecture: string;
  memoryGb: number;
  capabilities: string[];
  providers: ProviderStatus[];
  maxConcurrent: number;
  configuredMax: number | null;
  /** Extra slots for light tasks (input triage, replans) on top of maxConcurrent; 0 disables. */
  lightSlots: number;
  configuredLight: number | null;
  workspacesDir: string;
  priority: number;
  schedule: Array<{ days: number[]; from: string; to: string }>;
  status: "online" | "offline" | "draining";
  draining: boolean;
  resources: WorkerResources | null;
  version: string | null;
  registeredAt: number;
  lastHeartbeat: number;
}

export type EventLevel = "info" | "warn" | "error" | "decision" | "success";

export interface StudioEvent {
  id: number;
  projectId: string | null;
  taskId: string | null;
  ts: number;
  type: string;
  level: EventLevel;
  message: string;
  data: Record<string, unknown> | null;
}

export interface Finding {
  id: string;
  projectId: string;
  taskId: string | null;
  source: string;
  severity: string;
  file: string | null;
  line: number | null;
  title: string;
  description: string;
  evidence: string;
  suggestion: string;
  blocking: boolean;
  status: "open" | "resolved" | "superseded";
  repairTaskId: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface GateRow {
  id: number;
  projectId: string;
  taskId: string | null;
  cycle: number;
  gate: string;
  status: GateStatus;
  summary: string;
  command?: string | null;
  durationMs?: number | null;
  output?: string | null;
  details?: Record<string, unknown> | null;
  createdAt: number;
}

export interface Artifact {
  id: string;
  projectId: string;
  taskId: string | null;
  executionId: string | null;
  workerId: string | null;
  kind: string;
  name: string;
  workerPath: string;
  storedPath: string | null;
  sizeBytes: number | null;
  mimeType: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export interface Criterion {
  id: string;
  projectId: string;
  text: string;
  requirementIds: string[];
  verification: string;
  mandatory: boolean;
  status: "unverified" | "verified" | "failed";
  evidence: string | null;
  updatedAt: number;
}

export interface DocEntry {
  path: string;
  version: number;
  updatedAt: number;
  size: number;
}

export interface ProjectBundle {
  project: ProjectSummary;
  tasks: Task[];
  executions: Execution[];
  gates: GateRow[];
  findings: Finding[];
  criteria: Criterion[];
  artifacts: Artifact[];
  docs: DocEntry[];
  events: StudioEvent[];
  /** User inputs added after the assignment (older servers omit it). */
  inputs?: ProjectInput[];
}

export type ProjectInputStatus = "pending" | "triaging" | "applied" | "needs_decision" | "failed" | "superseded";

export interface ProjectInput {
  id: string;
  projectId: string;
  seq: number;
  text: string;
  attachments: Array<{ name: string; size: number; path: string }>;
  status: ProjectInputStatus;
  decision: "add_tasks" | "update_criteria" | "replan" | "no_change" | "needs_decision" | "included_in_plan" | null;
  summary: string | null;
  taskKeys: string[];
  triageTaskId: string | null;
  question: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Metrics {
  executions: { total: number; succeeded: number | null; failed: number | null; lost: number | null; running: number | null; avgDurationMs: number | null };
  byProvider: Array<{ provider: string; total: number; succeeded: number | null; failed: number | null; avgDurationMs: number | null; inputTokens: number | null; outputTokens: number | null }>;
  byRole: Array<{ role: string; total: number; succeeded: number | null; avgDurationMs: number | null }>;
  failureClasses: Array<{ failureClass: string; n: number }>;
  queue: { avgQueueMs: number | null };
  retries: { retries: number | null; interruptions: number | null };
  gateFailures: Array<{ gate: string; n: number }>;
  tasks: Array<{ status: string; n: number }>;
}

export interface Overview {
  projects: ProjectSummary[];
  workers: Worker[];
  metrics: Metrics;
  recentEvents: StudioEvent[];
}

export interface ProvidersInfo {
  workers: Array<{ workerId: string; status: Worker["status"]; providers: ProviderStatus[] }>;
  cooldowns: Array<{ workerId: string; providerId: string; cooldownUntil: number; lastError: string | null; lastFailureClass: string | null }>;
  stats: Metrics["byProvider"];
}

export interface AgentDefinition {
  id: string;
  role: string;
  category: "management" | "engineering" | "quality" | "custom";
  responsibilities: string[];
  instructions: string;
  skills: string[];
  allowedTools: string[];
  requiredCapabilities: string[];
  preferredProviders: string[];
  complexity: "light" | "standard" | "complex";
  qualityRequirements: string[];
  resourceLimits: { timeoutMinutes?: number; memoryMB?: number };
  retryPolicy: { maxAttempts: number; backoffSeconds: number; backoffMultiplier: number };
  version: string;
  /** builtin (repository), custom (user catalog) or overridden (user catalog replaces a built-in). */
  source?: CatalogSource;
}

export type CatalogSource = "builtin" | "custom" | "overridden";

export interface CatalogMeta {
  capabilities: string[];
  providers: string[];
  adapters: string[];
  categories: string[];
}

export interface ProviderSettings {
  disabled: string[];
  order: string[];
  models: Record<string, string>;
  ollama: { host: string; roleModels: Record<string, string> };
  ollamaHostFromEnv?: boolean;
}

export interface Skill {
  name: string;
  description: string;
  version: string;
  triggers: string[];
  adapters: string[];
  roles: string[];
  body: string;
  hash: string;
  files: string[];
  source?: CatalogSource;
}

export interface Lesson {
  id: string;
  projectId: string | null;
  category: string;
  text: string;
  status: "proposed" | "accepted" | "rejected" | string;
  createdAt: number;
}

export interface AuditEntry {
  id: number;
  ts: number;
  worker_id: string | null;
  project_id: string | null;
  execution_id: string | null;
  actor: string;
  action: string;
  detail: string;
  outcome: string | null;
}

export interface SystemInfo {
  uptimeSec: number;
  rssMB: number;
  heapUsedMB: number;
  cpuPercentSinceLastCall: number;
  dbSizeMB: number;
  sandbox: { available: boolean; detail?: string; [k: string]: unknown };
  bind: string;
  tls: boolean;
  catalogErrors: string[];
}

export interface LogEntry {
  id?: number;
  ts: number;
  stream: string;
  text: string;
}

export interface ReferenceFile {
  name: string;
  content: string;
  encoding: "utf8" | "base64";
  mimeType?: string;
}

export interface NewProjectInput {
  name: string;
  assignment: string;
  repositoryUrl?: string;
  localPath?: string;
  /** New projects only: absolute folder (default <projectsDir>/<slug>). */
  directory?: string;
  references: ReferenceFile[];
  settings: Partial<ProjectSettings>;
  /** Workflow profile id from `workflows/` (GET /api/workflows). */
  workflow?: string;
  autoStart: boolean;
}

export interface WorkflowProfile {
  id: string;
  name: string;
  description: string;
  settings: { maxParallelTasks?: number; autonomy?: Record<string, number | boolean> };
  body: string;
}

export interface StudioSettings {
  projectsDir: string;
  /** False in server-only mode until a root is configured: new projects then stay in the worker workspace. */
  active: boolean;
  projectsDirFromEnv: boolean;
}

export interface McpServer {
  name: string;
  description: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args: string[];
  /** Values are masked ("********") by the API. */
  env: Record<string, string>;
  url?: string;
  headers: Record<string, string>;
  enabled: boolean;
  sandbox: boolean;
  allowRead: string[];
}

export interface McpTestResult {
  ok: boolean;
  tools: string[];
  error?: string;
  sandboxed: boolean;
}

export interface McpCandidate {
  id: string;
  source: string;
  sourceLabel: string;
  originalName: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args: string[];
  urlDisplay?: string;
  envKeys: string[];
  headerKeys: string[];
  missingValues: string[];
  oauthLikely: boolean;
  alreadyAdded: boolean;
}
