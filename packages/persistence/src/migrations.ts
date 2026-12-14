/**
 * Ordered, append-only schema migrations. Never edit an applied migration;
 * add a new one instead.
 */
export const MIGRATIONS: Array<{ id: number; name: string; sql: string }> = [
  {
    id: 1,
    name: "initial",
    sql: `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  assignment TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  settings TEXT NOT NULL,
  repo_origin TEXT NOT NULL,
  source_path TEXT,
  repository_url TEXT,
  repo_path TEXT,
  home_worker_id TEXT,
  adapter TEXT,
  commands TEXT NOT NULL DEFAULT '{}',
  counters TEXT NOT NULL DEFAULT '{}',
  blocker TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  role TEXT,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  dependencies TEXT NOT NULL DEFAULT '[]',
  required_caps TEXT NOT NULL DEFAULT '[]',
  preferred_provider TEXT,
  complexity TEXT NOT NULL DEFAULT 'standard',
  skills TEXT NOT NULL DEFAULT '[]',
  input TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  validation TEXT,
  branch TEXT,
  base_branch TEXT,
  workspace TEXT,
  parent_task_id TEXT,
  cycle INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  infra_interruptions INTEGER NOT NULL DEFAULT 0,
  review_cycles INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  last_provider TEXT,
  last_fingerprint TEXT,
  blocked_reason TEXT,
  not_before INTEGER NOT NULL DEFAULT 0,
  lease_worker_id TEXT,
  lease_execution_id TEXT,
  lease_token TEXT,
  lease_expires_at INTEGER,
  commit_sha TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  UNIQUE(project_id, key)
);
CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);
CREATE INDEX idx_tasks_lease ON tasks(lease_expires_at) WHERE lease_expires_at IS NOT NULL;

CREATE TABLE executions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  role TEXT,
  task_type TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  failure_class TEXT,
  fingerprint TEXT,
  error TEXT,
  summary TEXT,
  session_id TEXT,
  usage TEXT,
  queued_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER
);
CREATE INDEX idx_exec_task ON executions(task_id);
CREATE INDEX idx_exec_project ON executions(project_id, started_at);
CREATE INDEX idx_exec_status ON executions(status);

CREATE TABLE execution_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  stream TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX idx_logs_exec ON execution_logs(execution_id, id);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  task_id TEXT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT
);
CREATE INDEX idx_events_project ON events(project_id, id);

CREATE TABLE workers (
  id TEXT PRIMARY KEY,
  name TEXT,
  platform TEXT NOT NULL,
  architecture TEXT NOT NULL,
  memory_gb REAL NOT NULL,
  capabilities TEXT NOT NULL,
  providers TEXT NOT NULL,
  max_concurrent INTEGER NOT NULL,
  configured_max INTEGER,
  workspaces_dir TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  schedule TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  draining INTEGER NOT NULL DEFAULT 0,
  resources TEXT,
  version TEXT,
  registered_at INTEGER NOT NULL,
  last_heartbeat INTEGER NOT NULL
);

CREATE TABLE provider_state (
  worker_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_failure_class TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (worker_id, provider_id)
);

CREATE TABLE gate_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  cycle INTEGER NOT NULL,
  gate TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  command TEXT,
  output TEXT,
  details TEXT,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_gates_project ON gate_results(project_id, cycle);

CREATE TABLE findings (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  source TEXT NOT NULL,
  severity TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence TEXT NOT NULL,
  suggestion TEXT NOT NULL,
  blocking INTEGER NOT NULL,
  status TEXT NOT NULL,
  repair_task_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX idx_findings_project ON findings(project_id, status);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT,
  execution_id TEXT,
  worker_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  worker_path TEXT NOT NULL,
  stored_path TEXT,
  size_bytes INTEGER,
  mime_type TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_artifacts_project ON artifacts(project_id);

CREATE TABLE acceptance_criteria (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  requirement_ids TEXT NOT NULL DEFAULT '[]',
  verification TEXT NOT NULL,
  mandatory INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'unverified',
  evidence TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE memory_docs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path)
);

CREATE TABLE agent_roles (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  definition TEXT NOT NULL,
  source TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, id)
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  worker_id TEXT,
  project_id TEXT,
  execution_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  outcome TEXT
);
CREATE INDEX idx_audit_project ON audit_log(project_id, id);

CREATE TABLE lessons (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  category TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_at INTEGER NOT NULL
);
`,
  },
  {
    id: 2,
    name: "project_inputs",
    sql: `
CREATE TABLE project_inputs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  attachments TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  decision TEXT,
  summary TEXT,
  task_keys TEXT NOT NULL DEFAULT '[]',
  triage_task_id TEXT,
  question TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, seq)
);
CREATE INDEX idx_inputs_project ON project_inputs(project_id, seq);
`,
  },
  {
    id: 3,
    name: "worker_light_slots",
    sql: `
ALTER TABLE workers ADD COLUMN light_slots INTEGER NOT NULL DEFAULT 1;
ALTER TABLE workers ADD COLUMN configured_light INTEGER;
`,
  },
];
