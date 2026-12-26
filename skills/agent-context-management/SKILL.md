---
name: agent-context-management
description: "Manage context in long autonomous tasks: checkpoints, compact handoff notes, loading only role-relevant skills, and resuming after a crash without losing state."
version: "1.0.0"
triggers: ['long task', 'handoff', 'checkpoint', 'context', 'resume']
roles: []
---

# Agent context management

## Keep state outside the conversation
- Durable state lives in files and the workflow store: task list, decisions, evidence paths, open defects.
  The conversation is a cache, not the source of truth.
- After each meaningful step write a short progress note: what was done, what was verified (with paths),
  what is next, what is blocked. Keep it under ~40 lines; link to files instead of pasting them.

## Load little
- Load only the skills of the current role and task. Read files by section, not whole large files.
- Summarise long tool output into the facts needed; keep raw logs on disk.
- Do not re-derive facts already recorded in notes; do not re-run expensive jobs whose results exist.

## Handoff and resume
- A handoff note must let a fresh agent continue: goal, acceptance criteria, current state, exact next
  command, known pitfalls, files touched, what must not be changed.
- On crash or timeout resume from the last checkpoint, not from the beginning; verify the checkpoint
  (files exist, tests still pass) before continuing.
- Heavy jobs (engine builds, renders, ML) run one at a time when the machine is memory-limited; use a
  lock and record the job id so a resumed agent does not start a duplicate.
