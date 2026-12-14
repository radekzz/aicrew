# Performance and resource usage report

All numbers were **measured** on the development machine: MacBook Pro M1 Pro, 16 GB RAM, 10 CPU cores, macOS 26, Node 24.13. Studio running in standalone mode (control plane + one local worker), isolated `STUDIO_HOME`.

## Control plane (spec §18 target: ~128-256 MB, low CPU)

| Situation | RSS | Heap used | CPU | Source |
|---|---|---|---|---|
| Idle, 34 s after start, worker connected | 134 MB | 25 MB | 0.5 % | `/api/system` |
| Running a real project, one agent session active (≈ 10 min uptime) | 70 MB | - | 0.3 % | `/api/system` |
| Running a real project after restart, agent active | 83 MB | - | 0.1 % | `ps` |

RSS varies with V8 heap growth/compaction; it stayed well inside the target in every sample. The control plane does no inference, builds or browser work; its CPU is the 2 s orchestration tick, long-poll handling and WebSocket batching (250 ms).

Before a fix found during the real run, the worker's long-poll returned after 0.5 s instead of 20 s, producing ~2 requests/s and a log line per request. After the fix: one lease request per 20 s per idle worker and no per-request logging.

## Worker

| Situation | RSS | CPU |
|---|---|---|
| Idle, connected | 167 MB (just after capability detection) | ≈ 0 % |
| Supervising one agent session | 69 MB | ≈ 0 % |
| Claude Code agent process (child of the worker) | 164 MB | 1-10 % (bursty) |

Heavy resource usage comes from project commands (npm install, builds, test runners, Chromium for visual checks) and is bounded by the worker's `maxConcurrentAgents` (default 2 on 16 GB; the light slot, default 1, adds one more AI session for input triage or a replan, which run no project commands) and the admission rules: no new work below 20 % battery, below 2 GB free disk, or below 1.2 GB available memory while tasks are running.

## Storage

| Item | Size |
|---|---|
| SQLite database after bootstrap + analysis + architecture of a real project | ≈ 1 MB (db + WAL) |
| Headless Chromium (Playwright, one-time) | ≈ 100 MB |
| `node_modules` of the studio | ≈ 250 MB |
| Dashboard build (`dist`) | 1.4 MB (entry chunk 154 kB gzip, heavy views lazy-loaded) |

## Test suite

`pnpm test`: 84 tests in ≈ 30 s (the e2e pipeline test runs a full project with scripted providers, real git and real `npm test` in ≈ 26 s).

## Real agent durations (Claude Code, subscription)

| Task | Duration |
|---|---|
| Analysis (Scenario A assignment → requirements + 20+ measurable acceptance criteria) | ≈ 5 min |
| Architecture with feasibility probing (first attempt, interrupted by a planned restart) | 16 min |

The architecture prompt was subsequently time-boxed (no prototype scaffolding during feasibility checks). Further durations are listed in `docs/acceptance-report.md`.
