---
id: standard
name: Standard delivery
description: Balanced default for web apps, services and libraries. Full review, repair, quality and acceptance cycles with moderate quota usage.
settings:
  maxParallelTasks: 2
  autonomy:
    maxTaskAttempts: 4
    maxReviewCycles: 3
    maxQualityCycles: 4
    maxAcceptanceCycles: 2
    maxTasks: 24
    agentTimeoutMinutes: 45
---

# Standard delivery workflow

Phases (durable state machine in `packages/orchestrator/src/engine.ts`):

1. **REQUIREMENTS / ANALYSIS** - business analyst turns the assignment into requirements and measurable acceptance criteria.
2. **ARCHITECTURE** - software architect chooses the stack, adapter commands, feasibility and decisions (ADRs).
3. **PLANNING** - project planner produces a task DAG (dependencies, roles, complexity, acceptance mapping).
4. **IMPLEMENTATION** - engineers work in parallel git worktrees; every task is independently reviewed (different provider when possible), repaired, then merged into `studio/integration`.
5. **QUALITY** - worker collects evidence (install, build, typecheck, lint, unit/integration/e2e tests, visual and performance checks, dependency audit, docs); security and visual reviewers inspect it; failing gates create repair tasks.
6. **ACCEPTANCE** - acceptance reviewer verifies each criterion against evidence; unmet criteria create repair tasks.
7. **DELIVERY** - main is fast-forwarded (new repositories), final report and retrospective (lessons proposed for human review).

Every loop is bounded by the limits above; exceeding a limit blocks the task/project with a blocker report instead of looping.
