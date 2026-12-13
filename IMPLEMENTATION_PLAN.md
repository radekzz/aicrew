# Implementation plan

The plan follows the roadmap of SPECIFICATION.md §26. Status: ✅ implemented and verified, 🟡 implemented, partially verified, ⛔ blocked by the environment. Evidence for every item is listed in PROGRESS.md and docs/acceptance-report.md.

## 0. Preparation

| Step | Status | Result |
|---|---|---|
| Inspect environment and tools | ✅ | Node 24.13, git 2.38, Claude Code 2.1.263, Codex 0.156.1, Unity 6000.3.29f1, Blender, Xcode, Android SDK, .NET, Python; Ollama, OpenCode, Unreal not installed; 16 GB RAM, ~22 GB free disk |
| Verify provider CLI capabilities | ✅ | `claude -p` stream-json + `--json-schema` structured output, `--restricted`, sandbox settings, `claude auth status`; `codex exec --json --output-schema --sandbox`, `codex login status`, resume via `-c sandbox_mode` |
| Evaluate existing solutions | ✅ | LangGraph, CrewAI, AutoGen, OpenHands, Temporal/BullMQ evaluated → ADR-001 |
| Architecture decision record | ✅ | ARCHITECTURE.md (ADR-001 … ADR-007) |
| Measurable acceptance criteria | ✅ | spec §27 scenarios A-I + §28 definition of done, mapped in docs/acceptance-report.md |

## Phase 1 - Core foundation ✅

Monorepo (pnpm workspaces, Node native TS), shared Zod schemas, SQLite persistence with migrations, project management, Claude Code adapter, basic workflow (analysis → plan → implement), worker runtime and logs.

## Phase 2 - Autonomous development loop ✅

Requirements analysis, architecture, task DAG planning, implementation, independent review (different provider preferred), automated repair with fingerprinting/backoff/strategy change, quality gates with real evidence, acceptance, delivery, final report, retrospective.

## Phase 3 - Parallel execution ✅

Git worktree per task, integration branch, conflict detection → conflict-resolution tasks, `maxParallelTasks` per project and `maxConcurrent` per worker, resource-aware leasing.

## Phase 4 - Dashboard 🟡 → see PROGRESS.md

React + Vite + Tailwind dashboard: projects overview, wizard, mission control (overview, timeline, task board, DAG), agent/execution monitor with live logs, quality center, workers, providers, agents & skills, system, controls. Live WebSocket updates.

## Phase 5 - Distributed execution 🟡

Worker registration with capabilities and providers, heartbeats, long-poll leases, log streaming, artifact upload, durable pending completions, lease expiry recovery, worker limits/schedules, admin vs worker tokens, TLS option, git-remote synchronisation for multi-worker projects. Verified with worker processes on one machine; a second physical machine was not available.

## Phase 6 - Project adapters 🟡

Generic, Node.js, React/Vite, React Native/Expo, Python, .NET, Unity, Unreal, Blender. Verified with real tools: Node, React/Vite, Python, .NET, Blender; Unity editor discovery; Unreal ⛔ (not installed); RN/Expo unit level only.

## Phase 7 - Hardening ✅

Recovery after restart, lease expiry, rate-limit cooldowns, sandboxing, command policy, secret redaction, audit log, prompt-injection hardening, resource limits, performance measurement.

## Phase 8 - Final validation 🟡

Automated test suite (unit, integration, e2e), real autonomous project runs with Claude Code and Codex, acceptance report, documentation, known issues. See docs/acceptance-report.md for what was and was not verified.
