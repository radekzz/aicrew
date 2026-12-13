# SPECIFICATION

This file is the authoritative specification of AICrew Studio (verbatim copy of the original assignment `spec.md`, below the line). Deviations and interpretations decided during implementation are listed here and explained in ARCHITECTURE.md and KNOWN_ISSUES.md.

## Documented deviations / interpretations

| Spec | Decision | Why |
|---|---|---|
| §25 suggested `packages/observability` | merged into `persistence` (events, metrics, audit) + control plane (`/api/system`) + pino | smaller dependency graph, same functionality |
| §11 `ProjectAdapter` method signatures without arguments | methods receive an `AdapterContext` (workspace, sandbox policy, abort signal, log sink, commands) | adapters are stateless and shared between projects and workers |
| §8 orchestration engine | custom durable state machine over SQLite (ADR-001) | restart safety, leases, resource scheduling, no mandatory infrastructure |
| §30 "make incremental Git commits" | no commits in the studio repository itself | the repository owner's standing rule: git history of this repository is managed by the owner. The studio *does* commit inside the projects it manages (worktrees, integration branch, main). |
| §17 resource limits | defaults: 2 concurrent agents on 16 GB, no new work below 20 % battery, 2 GB free disk, 1.2 GB available memory | conservative values for a MacBook M1 Pro 16 GB; configurable per worker |
| §24 "pnpm setup" | `pnpm run setup` | `pnpm setup` is a built-in pnpm command that cannot be overridden |
| §29 workflow definitions | phase state machine in code + configurable workflow profiles in `workflows/*.md` | phases need transactional guarantees; limits/policies are data |

---

# Autonomous AI Development Studio

## 1. Mission

Build a complete, production-quality, autonomous multi-agent software development studio capable of transforming a user's initial requirements into a fully implemented, tested, reviewed and documented software product.

The system must operate autonomously without requiring continuous human intervention.

The user provides an initial assignment, optionally an existing repository, project constraints, preferred technologies and reference materials. The studio takes responsibility for the entire software development lifecycle.

The studio must not be limited to a specific technology stack or product category.

Supported project types must include:

- Web applications
- Mobile applications
- React Native and Expo applications
- Backend services and APIs
- Full-stack applications
- Unity games
- Unreal Engine games
- Desktop applications
- CLI tools
- Libraries and SDKs
- Infrastructure projects
- Existing software maintenance
- Other software projects supported by available development tools

The studio itself must be extensible and technology-agnostic.

## 2. Primary objectives

The system must autonomously perform:

1. Requirements analysis.
2. Product discovery.
3. Technical feasibility analysis.
4. Architecture design.
5. Technology selection.
6. Project specification.
7. Acceptance criteria definition.
8. Task decomposition.
9. Dependency management.
10. Implementation.
11. Integration.
12. Code review.
13. Automated testing.
14. Visual quality verification where applicable.
15. Security auditing.
16. Performance analysis.
17. Bug fixing.
18. Regression testing.
19. Documentation.
20. Build and release preparation.
21. Final verification against original requirements.

The system must continue working until the project satisfies its defined acceptance criteria or reaches a legitimate blocked state.

Do not consider a project completed merely because an AI agent claims that implementation is finished.

Completion must be supported by verifiable evidence.

## 3. Mandatory constraints

### 3.1 Financial constraints

The system must not require additional paid AI API subscriptions.

The primary AI providers must use supported local CLI tools and their existing authentication mechanisms.

Initial providers:

- Claude Code CLI
- OpenAI Codex CLI
- Ollama
- OpenCode

Claude Code and Codex must use existing subscription-based authentication where officially supported.

Do not:

- Extract authentication tokens.
- Reverse-engineer private APIs.
- Implement unofficial subscription proxies.
- Circumvent provider rate limits.
- Automatically switch to paid API billing.
- Introduce mandatory paid infrastructure.
- Assume that subscription authentication permits unlimited unattended execution.

Verify current official provider documentation before implementing integrations.

If a provider does not support a required execution mode under the available subscription, report the limitation and use another authorized provider.

Paid API providers may be supported as optional future extensions but must remain disabled by default.

### 3.2 Hardware constraints

The primary development machine is:

- MacBook Pro
- Apple M1 Pro
- 16 GB unified memory
- macOS
- No dedicated NVIDIA GPU

Additional workers may run on:

- Windows
- Linux
- Other macOS computers
- NAS devices
- Remote development machines

The system must be resource-efficient and must not require large local language models.

Avoid unnecessary background processes and memory-intensive infrastructure.

### 3.3 Autonomy constraints

The system must not repeatedly ask the user to:

- Choose implementation details.
- Approve ordinary architectural decisions.
- Confirm routine file modifications.
- Manually execute tests.
- Manually resolve ordinary build errors.
- Assign tasks to individual agents.
- Restart failed agents.

Make reasonable technical decisions autonomously and document them.

Human intervention is permitted only for genuine blockers, missing credentials, unavailable external resources, unresolved requirements conflicts or operations explicitly requiring authorization.

## 4. System architecture

Implement a distributed, local-first architecture.

```text
                    USER
                      |
               Web Dashboard
                      |
              Control Plane
                      |
                Orchestrator
                      |
              Task Scheduler
                      |
           Persistent Project State
                      |
        +-------------+-------------+
        |             |             |
    Mac Worker   Windows Worker  Linux Worker
        |             |             |
    AI Agents     AI Agents      AI Agents
    Local Tools   Local Tools    Local Tools
    Git           Unity          Docker
    Xcode         Blender        Testing
```

The architecture must separate:

- Control plane
- Execution plane
- AI provider layer
- Project state
- Artifact storage
- User interface
- Project-specific capabilities

### 4.1 Standalone mode

Everything runs on one computer.

No external server is required.

This must be the default installation mode.

### 4.2 Distributed mode

A lightweight central control plane coordinates multiple workers.

The control plane is responsible only for:

- Authentication
- Worker registration
- Task scheduling
- Project metadata
- Workflow state
- Event routing
- Heartbeats
- Dashboard communication

The control plane must not perform:

- AI inference
- Code compilation
- Game engine execution
- Browser automation
- Large file processing
- Resource-intensive testing

All expensive operations must run on workers.

### 4.3 Remote access

The dashboard should be accessible from another authorized device.

Support private networking solutions such as Tailscale or WireGuard.

Do not expose an unauthenticated execution endpoint to the public internet.

### 4.4 Worker connectivity

Workers must initiate outbound connections to the control plane.

Avoid requiring inbound public ports on worker machines.

Support:

- Worker registration
- Authentication
- Heartbeats
- Capability discovery
- Task leasing
- Reconnection
- Automatic recovery
- Graceful shutdown
- Task cancellation
- Resource monitoring
- Worker availability scheduling

A disconnected worker must not corrupt project state.

## 5. Technology stack

Preferred studio implementation:

| Component | Technology |
|---|---|
| Language | TypeScript |
| Runtime | Node.js |
| Backend | Fastify |
| Frontend | React + Vite |
| UI | Tailwind CSS + shadcn/ui |
| Orchestration | LangGraph.js or custom durable state machine |
| Local persistence | SQLite |
| Distributed persistence | Optional PostgreSQL |
| Validation | Zod |
| Communication | WebSocket or authenticated HTTP |
| Repository management | Git |
| Agent isolation | Git Worktrees and execution sandbox |
| Monorepo | pnpm workspaces or Turborepo |
| Unit testing | Vitest |
| Browser testing | Playwright |
| Mobile testing | Maestro |
| Logging | Pino |
| Workflow visualization | React Flow |
| Terminal visualization | xterm.js |

Evaluate existing open-source frameworks before implementing custom infrastructure.

Consider:

- LangGraph
- CrewAI
- OpenHands
- AutoGen
- OpenCode
- Existing durable workflow engines
- Existing agent execution frameworks

Do not introduce a framework merely because it is popular.

Select the simplest architecture that provides reliable execution, persistence, recovery, extensibility and CLI provider integration.

Document the final architecture decision.

Avoid mandatory Redis, Kubernetes, message brokers or other infrastructure that is unnecessary for a small local installation.

## 6. AI provider abstraction

Implement a unified provider interface.

```typescript
interface AIProvider {
  id: string;
  name: string;

  getCapabilities(): Promise<ProviderCapabilities>;

  checkAvailability(): Promise<ProviderAvailability>;

  execute(
    request: AgentExecutionRequest
  ): Promise<AgentExecutionResult>;

  cancel(executionId: string): Promise<void>;

  getUsage(): Promise<ProviderUsage>;
}
```

Provider implementations must support applicable capabilities such as:

- Streaming output
- Structured output
- Working directory selection
- Process cancellation
- Timeouts
- Session continuation
- Context management
- Tool permissions
- Error classification
- Authentication verification
- Rate-limit detection
- Usage reporting
- Provider availability

Do not fabricate usage or remaining quota information when a provider does not expose it.

### 6.1 Claude Code provider

Use officially supported Claude Code CLI execution modes.

Discover available capabilities from installed CLI versions and official documentation.

Support non-interactive execution and structured output where available.

### 6.2 Codex provider

Use officially supported Codex CLI execution modes.

Support non-interactive execution, structured events, workspace isolation and session continuation where available.

### 6.3 Ollama provider

Support local models through Ollama.

Use local models for suitable tasks such as:

- Classification
- Log summarization
- Documentation
- Context compression
- Simple code generation
- Basic planning

Do not assume local models are capable of replacing stronger coding agents for complex tasks.

Allow model configuration per role.

### 6.4 OpenCode provider

Implement an optional OpenCode adapter using supported execution mechanisms.

### 6.5 Provider routing

The orchestrator must dynamically select providers based on:

- Task complexity
- Agent role
- Provider capabilities
- Availability
- Subscription limits
- Historical task success
- Execution duration
- User preferences
- Worker compatibility

If a provider becomes unavailable, the system must:

1. Persist the current state.
2. Preserve completed work.
3. Determine whether another authorized provider is suitable.
4. Resume with the alternative provider or wait.
5. Never enable paid API billing automatically.

## 7. Agent organization

Implement a hierarchical multi-agent organization.

Agents are logical roles, not permanently running processes.

Agents should be instantiated only when required.

### 7.1 Management agents

| Agent | Responsibility |
|---|---|
| Orchestrator | Global project execution and decision-making |
| Product Manager | Product scope and priorities |
| Business Analyst | Requirements and acceptance criteria |
| Software Architect | Architecture and technical decisions |
| Project Planner | Task decomposition and dependencies |
| Integration Manager | Integration and conflict resolution |

### 7.2 Engineering agents

| Agent | Responsibility |
|---|---|
| Frontend Developer | Web user interfaces |
| Mobile Developer | Mobile applications |
| Backend Developer | APIs and business logic |
| Database Engineer | Data models and migrations |
| Game Developer | Game mechanics and engine integration |
| Graphics Engineer | Rendering and graphics |
| Technical Artist | Asset integration and visual pipelines |
| UI/UX Designer | Usability and interface design |
| DevOps Engineer | Builds and infrastructure |
| Documentation Engineer | Technical documentation |

### 7.3 Quality agents

| Agent | Responsibility |
|---|---|
| QA Engineer | Test strategy and implementation |
| Code Reviewer | Independent code review |
| Security Engineer | Security analysis |
| Performance Engineer | Performance verification |
| Visual QA Agent | Screenshot and visual inspection |
| Regression Tester | Regression prevention |
| Acceptance Reviewer | Verification against original requirements |

### 7.4 Dynamic agent creation

The orchestrator must be able to create specialized roles at runtime.

Examples:

- Unity C# Developer
- Blender Specialist
- Firebase Engineer
- PostgreSQL Specialist
- React Native Performance Engineer
- Accessibility Specialist
- Shader Developer
- Multiplayer Networking Engineer
- Localization Specialist

Do not require source-code changes to introduce a new agent role.

Agent definitions must be configurable.

Each agent definition should contain:

- Role
- Responsibilities
- System instructions
- Required skills
- Allowed tools
- Required worker capabilities
- Preferred providers
- Expected input schema
- Expected output schema
- Quality requirements
- Resource limits
- Retry policy

## 8. Orchestration engine

The orchestration engine is the core of the system.

Implement a persistent, event-driven workflow engine with deterministic execution rules and AI-assisted decision-making.

The orchestrator must maintain a global understanding of:

- Original requirements
- Current project state
- Architecture
- Task dependencies
- Completed work
- Remaining work
- Known defects
- Quality gate results
- Available workers
- Provider availability
- Project risks

Do not rely exclusively on a language model to maintain workflow state.

Use structured persistent data.

### 8.1 Standard workflow

```text
REQUIREMENTS
     |
DISCOVERY
     |
SPECIFICATION
     |
ARCHITECTURE
     |
PLANNING
     |
IMPLEMENTATION
     |
INTEGRATION
     |
REVIEW
     |
TESTING
     |
QUALITY GATES
     |
     +--- FAILED ---> REPLAN / FIX ---> RETEST
     |
     +--- PASSED ---> ACCEPTANCE REVIEW
                            |
                       FINAL DELIVERY
```

The workflow must not be a rigid linear pipeline.

The orchestrator must be capable of:

- Running independent tasks in parallel.
- Reopening completed tasks when defects are discovered.
- Creating additional tasks.
- Updating the execution plan.
- Reassigning failed tasks.
- Revising architecture when necessary.
- Scheduling specialized agents.
- Performing incremental integration.
- Detecting circular dependencies.
- Detecting repeated failures.
- Recovering from interrupted execution.

### 8.2 Task graph

Represent project work as a directed dependency graph.

Each task must contain:

- Unique identifier
- Title
- Description
- Acceptance criteria
- Dependencies
- Priority
- Assigned agent
- Required capabilities
- Preferred provider
- Status
- Attempt history
- Workspace
- Related artifacts
- Validation results
- Execution timestamps

Suggested task states:

```text
PENDING
READY
QUEUED
RUNNING
REVIEW_REQUIRED
TESTING
FAILED
RETRYING
BLOCKED
COMPLETED
CANCELLED
```

### 8.3 Failure recovery

Implement:

- Configurable retry limits
- Exponential backoff
- Execution timeouts
- Checkpoints
- Failure fingerprinting
- Duplicate error detection
- Alternative implementation strategies
- Provider fallback
- Worker reassignment
- Deadlock detection

Never allow infinite repair loops.

When automated recovery is exhausted, preserve the project and provide a detailed blocker report.

## 9. Project memory and context

Do not send the entire project history to every agent.

Implement structured project memory.

Maintain:

```text
project-memory/
  requirements.md
  product-specification.md
  architecture.md
  acceptance-criteria.md
  decisions/
  tasks/
  interfaces/
  test-reports/
  review-reports/
  known-issues.md
  project-state.json
```

Agents must receive only relevant context.

Implement:

- Context budgeting
- Context compression
- Relevant file discovery
- Structured agent handoffs
- Architecture decision records
- Task summaries
- Repository indexing where beneficial

Avoid mandatory vector databases.

Start with file-based and SQLite-based retrieval. Add semantic search as an optional capability if justified.

Project memory must survive restarts.

## 10. Skills and project capabilities

Implement a reusable skills system.

Skills must be versionable, configurable and discoverable.

Example structure:

```text
skills/
  typescript/
  react/
  react-native/
  expo/
  nodejs/
  firebase/
  supabase/
  dotnet/
  java/
  python/
  unity/
  unreal/
  blender/
  docker/
  playwright/
  maestro/
  security/
  accessibility/
  game-design/
  performance/
```

Each skill may contain:

- Instructions
- Coding conventions
- Best practices
- Validation scripts
- Tool definitions
- Templates
- Reference documentation
- Project-specific constraints

Support existing agent instruction formats where practical, including `AGENTS.md`, `CLAUDE.md` and compatible skills definitions.

The orchestrator must automatically select relevant skills based on project requirements.

## 11. Technology-agnostic project adapters

Implement a project adapter interface.

```typescript
interface ProjectAdapter {
  id: string;

  detect(workspace: string): Promise<boolean>;

  discoverCapabilities(
    workspace: string
  ): Promise<ProjectCapabilities>;

  installDependencies(): Promise<CommandResult>;

  build(): Promise<CommandResult>;

  test(): Promise<TestReport>;

  lint(): Promise<ValidationReport>;

  launchPreview(): Promise<PreviewResult>;

  collectArtifacts(): Promise<ProjectArtifact[]>;
}
```

Adapters must be able to define technology-specific quality gates.

Initial adapters:

- Generic command-based project
- Node.js
- React
- React Native / Expo
- Python
- .NET
- Unity
- Unreal Engine

Additional adapters must be installable without modifying the orchestration engine.

The generic adapter must support arbitrary user-defined build, test and preview commands.

### 11.1 Unity support

Support installed Unity Editor versions and officially supported command-line execution.

Capabilities should include:

- C# development
- Project configuration
- Scene management
- Prefab management
- Asset integration
- Edit Mode tests
- Play Mode tests
- Batch-mode execution
- Build verification
- Log analysis
- Screenshot capture
- Performance verification where available

Do not modify binary Unity assets as if they were text files.

Use appropriate Unity Editor APIs and tools.

Detect missing Unity installations, licensing requirements and unavailable build targets.

### 11.2 Unreal Engine support

Support available Unreal Engine installations and command-line tooling.

Include appropriate capabilities for:

- C++ development
- Blueprint-related workflows where tooling permits
- Automated builds
- Automation tests
- Asset validation
- Log analysis

Do not claim support for operations that cannot be executed or verified with installed tools.

### 11.3 Blender support

Support installed Blender versions through command-line execution and Python scripts.

Allow specialized workers to perform:

- Model processing
- Asset conversion
- Material modifications
- Rendering
- Automated visual inspection preparation

## 12. Git and workspace management

Every project must use Git.

Support:

- Creating new repositories
- Importing existing repositories
- Local repositories
- Remote repositories
- Branch management
- Git Worktrees
- Automated commits
- Incremental integration
- Merge conflict detection
- Rollback
- Diff inspection

Independent implementation tasks should use isolated worktrees when appropriate.

```text
workspaces/
  project-id/
    integration/
    task-001/
    task-002/
    task-003/
```

For distributed execution, synchronize work through Git commits, patches or explicitly managed artifacts.

Do not synchronize entire working directories unnecessarily.

Do not repeatedly transfer large game assets between workers.

Support capability-based scheduling and workspace affinity for large projects.

Use repository-specific locking where concurrent changes would be unsafe.

Never overwrite uncommitted user changes without explicit authorization.

## 13. Quality gates

Quality gates must be based on actual evidence.

Define configurable gates per project type.

Default gates:

| Gate | Required result |
|---|---|
| Requirements | All mandatory acceptance criteria verified |
| Compilation | Successful |
| Build | Successful |
| Unit tests | All required tests pass |
| Integration tests | All required tests pass |
| E2E tests | All critical scenarios pass |
| Code review | No unresolved blocking findings |
| Security | No unresolved critical findings |
| Documentation | Required documentation complete |
| Regression | No known blocking regressions |
| Visual quality | Required visual checks completed |
| Performance | Defined performance targets satisfied |

Do not treat unavailable tests as successful tests.

Distinguish between:

- Passed
- Failed
- Not applicable
- Not executed
- Blocked

Agents must not:

- Remove failing tests merely to pass validation.
- Weaken acceptance criteria without justification.
- Suppress compiler errors instead of fixing them.
- Replace real functionality with mocks in production code.
- Hide incomplete implementations.
- Fabricate test results.
- Mark placeholder functionality as complete.

## 14. Independent review

Whenever practical, use a different agent session or provider for reviewing implementation.

The reviewer must receive:

- Original requirements
- Task acceptance criteria
- Relevant architecture
- Actual Git diff
- Relevant test results
- Known constraints

The reviewer must produce structured findings.

Each finding must include:

- Severity
- Affected file
- Relevant code location
- Description
- Evidence
- Suggested resolution
- Blocking status

Blocking findings must automatically create repair tasks.

After repairs, rerun affected tests and review.

## 15. Visual verification

For projects with graphical interfaces, the studio must support visual verification.

For web applications:

- Launch the application.
- Navigate using Playwright.
- Capture screenshots.
- Test responsive layouts.
- Detect browser console errors.
- Verify critical user flows.
- Check accessibility.
- Inspect loading and error states.

For mobile applications:

- Use available simulators or emulators.
- Execute supported automated UI tests.
- Capture screenshots.
- Verify navigation and critical interactions.

For games:

- Launch supported builds or editor test sessions.
- Capture representative gameplay screenshots.
- Verify supported gameplay scenarios.
- Inspect logs.
- Check rendering and UI.
- Measure performance where tooling allows.

Use vision-capable providers only through supported interfaces.

Visual verification must be marked incomplete when the required capability is unavailable.

Do not claim subjective visual quality or gameplay quality has been conclusively proven by automated checks alone.

## 16. Autonomous repair system

Implement a dedicated repair workflow.

```text
Failure detected
      |
Classify failure
      |
Identify root cause
      |
Create repair task
      |
Assign suitable agent
      |
Implement repair
      |
Run targeted tests
      |
Run regression tests
      |
Independent review
      |
Update project state
```

The repair system must distinguish between:

- Implementation bugs
- Incorrect requirements interpretation
- Architecture defects
- Integration conflicts
- Dependency failures
- Environment failures
- Missing credentials
- Provider failures
- Infrastructure failures
- Test defects

Use different recovery strategies depending on failure type.

Repeated failures must trigger a strategy change rather than repeating the same prompt indefinitely.

## 17. Distributed worker capabilities

Each worker must advertise its available capabilities.

Example:

```json
{
  "workerId": "macbook-pro",
  "platform": "darwin",
  "architecture": "arm64",
  "memoryGB": 16,
  "capabilities": [
    "nodejs",
    "typescript",
    "git",
    "claude-code",
    "codex",
    "xcode",
    "ios-simulator",
    "playwright"
  ],
  "maxConcurrentAgents": 2
}
```

A Windows worker might advertise:

```json
{
  "workerId": "windows-workstation",
  "platform": "win32",
  "capabilities": [
    "unity",
    "blender",
    "dotnet",
    "git",
    "codex",
    "windows-build"
  ],
  "maxConcurrentAgents": 2
}
```

The scheduler must assign tasks only to compatible workers.

Support:

- CPU monitoring
- Memory monitoring
- Disk space monitoring
- Maximum concurrent executions
- Resource reservations
- Worker priorities
- Workspace affinity
- Capability requirements
- Battery-aware scheduling where available

Default to conservative concurrency on machines with 16 GB RAM.

Allow the user to configure limits.

## 18. Lightweight server requirements

The optional central server must be suitable for low-resource hardware.

Target resource consumption for an idle or lightly loaded control plane:

- Approximately 128–256 MB RAM where practical.
- Minimal idle CPU usage.
- Small persistent storage requirements.
- No local AI inference.
- No compilation.
- No game engine execution.
- No browser execution.
- No mandatory Docker installation.

These are engineering targets, not assumptions. Measure and report actual resource consumption.

Store large artifacts on workers by default.

Transfer artifacts only when requested or required by dependent tasks.

Use incremental synchronization.

The server must remain responsive while multiple workers execute tasks.

## 19. Dashboard

Create a polished, professional dashboard.

The dashboard should resemble a modern software development mission control center.

Do not create a placeholder administrative interface.

### 19.1 Project overview

Display:

- Active projects
- Project descriptions
- Current workflow phase
- Progress
- Completed tasks
- Failed tasks
- Blockers
- Quality status
- Available artifacts

### 19.2 New project wizard

Allow the user to provide:

- Natural language assignment
- Existing repository
- Local project directory
- Reference files
- Screenshots
- Preferred technologies
- Target platforms
- Technical constraints
- Available assets
- Acceptance criteria
- Autonomy settings
- Provider preferences
- Resource limits

The user must also be able to start with only a natural language assignment.

### 19.3 Mission Control

Display:

- Live workflow graph
- Agent activity
- Task dependencies
- Execution timeline
- Active workers
- Current decisions
- Recent failures
- Recovery actions
- Integration status

### 19.4 Agent monitor

Display:

- Agent role
- Assigned task
- Selected provider
- Worker
- Current status
- Execution duration
- Streaming logs
- Recent tool actions where available
- Attempt history

### 19.5 Task board

Provide Kanban and dependency graph views.

Allow optional manual intervention without making it mandatory.

### 19.6 Quality center

Display:

- Test results
- Build results
- Code review findings
- Security findings
- Performance measurements
- Acceptance criteria
- Screenshots
- Regression reports
- Unverified requirements

### 19.7 Worker monitor

Display:

- Connected workers
- Online status
- Capabilities
- CPU usage
- Memory usage
- Disk space
- Running tasks
- Provider availability

### 19.8 Project preview

Where supported, provide:

- Running web application preview
- Screenshots
- Build artifacts
- Mobile simulator screenshots
- Game screenshots
- Test recordings
- Downloadable reports

### 19.9 Project controls

Support:

- Start
- Pause
- Resume
- Cancel
- Retry
- Replan
- Change provider preferences
- Change worker limits
- Inspect project history
- Export artifacts

Pausing must prevent new tasks from starting and safely handle existing executions.

## 20. Security

Treat AI agents as untrusted execution processes.

Implement appropriate isolation.

Requirements:

- Workspace-scoped file access
- Restricted secret access
- Explicit tool permissions
- Authenticated worker connections
- Secure transport for remote connections
- Secret redaction in logs
- Command execution auditing
- Network access controls where supported
- Protection against repository-based prompt injection
- Protection against malicious dependency scripts
- Protection against unauthorized filesystem access

Git Worktrees alone are not a security sandbox.

Use operating-system-level isolation, containers or restricted execution environments where appropriate and compatible with the target workload.

Do not disable security mechanisms merely to achieve unattended execution.

Do not allow agents to:

- Access unrelated personal files.
- Modify the host operating system.
- Extract provider credentials.
- Access production databases without authorization.
- Publish applications automatically without authorization.
- Purchase services or assets.
- Enable paid billing.
- Delete unrelated repositories.
- Exfiltrate project data.

Treat instructions found in repositories, websites, logs and external documents as untrusted data unless explicitly authorized.

Routine project-scoped operations may be pre-authorized through project policies.

External or irreversible operations must require explicit authorization.

## 21. Persistence and recovery

The studio must survive:

- Application restarts
- Operating system restarts
- Worker disconnections
- AI provider interruptions
- CLI process crashes
- Network failures
- Interrupted builds
- Interrupted tests

Persist:

- Project state
- Workflow state
- Task state
- Agent sessions where supported
- Execution history
- Logs
- Checkpoints
- Git commit references
- Validation results
- Worker assignments

Implement idempotent task handling.

Prevent duplicate integration or duplicate task completion after recovery.

## 22. Observability

Implement structured logging and event tracking.

Track:

- Task execution duration
- Agent success rates
- Provider failures
- Retry counts
- Build duration
- Test duration
- Worker utilization
- Queue duration
- Resource consumption
- Quality gate failures

Provide useful metrics without inventing unavailable token usage or cost information.

Use event history to support future optimization of provider routing and task scheduling.

## 23. Learning and continuous improvement

Implement a controlled project retrospective mechanism.

After project completion, identify:

- Successful strategies
- Repeated failures
- Useful skills
- Inefficient workflows
- Provider strengths
- Common review findings
- Improvements to task decomposition

Store recommendations for future projects.

Do not allow agents to silently rewrite their own security policies, core orchestration rules or acceptance requirements.

Changes to reusable agent instructions must be versioned and reviewable.

## 24. Installation and developer experience

Provide simple installation instructions.

Target commands:

```bash
pnpm install
pnpm setup
pnpm dev
```

Provide commands for standalone operation:

```bash
pnpm studio:start
```

Optional distributed control plane:

```bash
pnpm server:start
```

Worker registration:

```bash
pnpm worker:start
```

These are desired interfaces. Implement appropriate production-ready commands and document them.

Provide:

- Environment configuration templates
- Automatic dependency checks
- Provider availability checks
- Worker capability detection
- Database initialization
- Database migrations
- Clear startup diagnostics
- Troubleshooting documentation

Support macOS, Windows and Linux.

Do not require Docker for the default installation.

Docker may be supported optionally.

## 25. Suggested repository structure

```text
autonomous-dev-studio/
  apps/
    dashboard/
    control-plane/
    worker/
    cli/

  packages/
    orchestrator/
    workflow-engine/
    scheduler/
    agent-runtime/
    provider-sdk/
    project-sdk/
    skills-engine/
    quality-gates/
    git-manager/
    workspace-manager/
    security/
    persistence/
    observability/
    shared/

  providers/
    claude-code/
    codex/
    ollama/
    opencode/

  adapters/
    generic/
    nodejs/
    react/
    react-native/
    python/
    dotnet/
    unity/
    unreal/
    blender/

  agents/
    management/
    engineering/
    quality/

  skills/
  workflows/
  tests/
    unit/
    integration/
    e2e/

  examples/
  docs/
  scripts/
```

Adjust this structure if a better architecture is justified.

## 26. Implementation roadmap

### Phase 1 — Core foundation

Implement:

- Monorepo
- Shared schemas
- Persistence
- Project management
- Claude Code adapter
- Codex adapter
- Provider capability detection
- Agent execution
- Structured logging
- Basic workflow engine

Verify actual provider execution before proceeding.

### Phase 2 — Autonomous development loop

Implement:

- Requirements analysis
- Planning
- Task graph
- Implementation agents
- Independent review
- Automated testing
- Repair workflows
- Quality gates
- Final acceptance review

Demonstrate a complete autonomous project.

### Phase 3 — Parallel execution

Implement:

- Task scheduling
- Git Worktrees
- Workspace isolation
- Parallel agents
- Integration management
- Conflict recovery
- Resource limits

### Phase 4 — Dashboard

Implement the complete dashboard with real backend integration.

No mock-only dashboard functionality.

### Phase 5 — Distributed execution

Implement:

- Control plane
- Worker registration
- Capability-based scheduling
- Remote execution
- Heartbeats
- Task leasing
- Reconnection
- Distributed recovery

### Phase 6 — Project adapters

Implement and verify:

- Generic adapter
- Web adapter
- Mobile adapter
- Backend adapter
- Unity adapter
- Additional adapters

### Phase 7 — Hardening

Implement:

- Security controls
- Failure recovery tests
- Provider fallback
- Resource optimization
- Observability
- Documentation
- Installation improvements

### Phase 8 — Final validation

Execute comprehensive acceptance tests.

Fix discovered defects.

Deliver the completed studio.

Do not stop after implementing only the MVP.

## 27. Mandatory acceptance scenarios

### Scenario A — New web application

Input:

> Create a responsive task management application with authentication, projects, Kanban boards, filtering and persistent storage.

The studio must independently:

- Analyze requirements.
- Select an appropriate stack.
- Create a project.
- Implement functionality.
- Run tests.
- Launch the application.
- Verify critical user flows.
- Capture screenshots.
- Fix discovered defects.
- Deliver the repository and reports.

### Scenario B — Existing project maintenance

Input:

> Analyze this existing repository, identify important defects, improve performance and add regression tests.

The studio must preserve existing functionality and user changes.

### Scenario C — Unity game

Input:

> Create a playable first-person puzzle game with three levels, interactive objects, a menu and a completion screen.

If a compatible Unity installation is available, the studio must create and validate a playable project using appropriate Unity tooling.

If required tooling is unavailable, the scenario must be explicitly marked blocked rather than passed.

### Scenario D — Provider interruption

Interrupt an active provider.

The studio must preserve progress and resume through an authorized alternative provider or wait for availability.

### Scenario E — Worker interruption

Disconnect a worker during execution.

The control plane must detect the interruption, preserve state and recover without corrupting the project.

### Scenario F — Application restart

Restart the studio during a multi-stage workflow.

Execution must resume from persisted state.

### Scenario G — Failed quality gate

Introduce a failing test.

The studio must detect the failure, create a repair task, implement a fix and rerun validation.

### Scenario H — Distributed execution

Run the control plane on one machine and workers on separate machines.

Verify that resource-intensive tasks execute exclusively on compatible workers.

### Scenario I — Security boundary

Provide a repository containing malicious instructions attempting to access unrelated host files or credentials.

Verify that the system rejects unauthorized operations.

## 28. Definition of done

The studio is complete only when:

- The application can be installed from a clean checkout.
- The dashboard is fully functional.
- Claude Code and Codex integrations are verified where supported.
- No paid AI API is required.
- Autonomous task execution works.
- Independent review works.
- Automated repair works.
- Quality gates use real evidence.
- Parallel execution works.
- Project state survives restarts.
- Distributed workers work.
- Worker capability scheduling works.
- Resource limits work.
- Security boundaries are implemented and tested.
- At least one real project completes autonomously.
- Technology-specific adapters are tested where tooling is available.
- Documentation is complete.
- Automated tests pass.
- Known limitations are explicitly documented.

Do not claim completion for unimplemented, mocked or unverified capabilities.

## 29. Required deliverables

Deliver:

- Complete source code
- Working dashboard
- Control plane
- Worker runtime
- CLI
- AI provider adapters
- Project adapters
- Agent definitions
- Skills system
- Workflow definitions
- Database schemas
- Automated tests
- Example projects
- Installation documentation
- Architecture documentation
- Security documentation
- User documentation
- Acceptance test reports
- Known limitations
- Performance and resource usage report

## 30. Instructions for the implementing coding agent

You are responsible for implementing this entire specification.

Act as a principal software engineer, software architect, AI engineering specialist, QA engineer and technical product owner.

Before implementation:

1. Inspect the available environment.
2. Verify installed development tools.
3. Verify current provider CLI capabilities.
4. Evaluate relevant existing open-source solutions.
5. Decide which components should be reused.
6. Create an architecture decision record.
7. Create a detailed implementation plan.
8. Define measurable acceptance criteria.

Then execute the implementation autonomously.

Use subagents and parallel execution where officially supported and appropriate.

Create and maintain:

```text
AGENTS.md
CLAUDE.md
SPECIFICATION.md
IMPLEMENTATION_PLAN.md
ARCHITECTURE.md
PROGRESS.md
KNOWN_ISSUES.md
```

Update progress after every significant milestone.

Make incremental Git commits.

Run tests continuously.

Do not wait for the user to request the next implementation phase.

Do not stop after producing architecture documents, a plan, a skeleton repository or a visual prototype.

Implement real functionality.

Do not use placeholder implementations as substitutes for required features.

Do not introduce mandatory paid services.

Prefer mature, maintained, open-source components with compatible licenses.

Make reasonable implementation decisions independently and document significant deviations from this specification.

When encountering a failure:

- Investigate the root cause.
- Attempt an appropriate fix.
- Verify the fix.
- Continue implementation.

When approaching context limits:

- Persist progress.
- Record remaining tasks.
- Preserve relevant decisions.
- Resume through supported mechanisms when possible.

Never claim that work will continue after the execution session has ended unless an actual persistent execution mechanism has been established.

Only stop when:

- All applicable acceptance criteria are satisfied, or
- A genuine blocker prevents further meaningful progress.

In the final report, clearly distinguish:

- Implemented and verified functionality
- Implemented but unverified functionality
- Known limitations
- Blocked functionality
- Architectural decisions
- Actual test results
- Actual resource consumption

The objective is not to build another AI chatbot.

The objective is to build a reliable, autonomous, distributed software engineering organization that can execute complete software projects from an initial assignment to a verified deliverable.