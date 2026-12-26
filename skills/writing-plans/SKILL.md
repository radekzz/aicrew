---
name: writing-plans
description: "Split a specification into independently testable tasks with exact interfaces and no gaps."
version: "1.0.0"
triggers: ["plan", "planning", "roadmap"]
roles: ["project-planner", "software-architect"]
license: MIT
# Shortened and adapted for the studio (changed from the original).
source: skill-library/superpowers/writing-plans
---

# Writing plans

The implementer knows the language but not this project or your decisions, and sees only their own task.

## Before splitting
- Map which files will be created or changed and what each is responsible for. Split by responsibility; keep files
  that change together in one task. Follow existing patterns.
- List project-wide constraints (versions, naming, limits) with exact values from the specification.

## Task size
- A task is the smallest unit with its own tests that a reviewer could reject while approving its neighbour.
- Fold setup, configuration and documentation into the task that needs them.
- Every task ends with a working, testable result. Prefer a thin end-to-end slice early.
- Depend on another task only when its output is really needed; tasks editing the same files must not run in
  parallel.

## Each task states
- Exact files, and exact names and signatures it consumes from earlier tasks and provides to later ones.
- Specific values fixed by the specification.
- Acceptance criteria that can be checked: input, expected result, how to verify it.
- Not the implementation itself, unless the algorithm is not obvious from the interface and tests.

Banned: "TBD", "handle edge cases", "add proper validation", "write tests". Name the cases.

## Review your own plan
1. Coverage: every requirement maps to a task and every criterion to a check.
2. Consistency: names and types match across tasks.
3. Risks: list the five inputs or failures most likely to hurt a real user that the specification does not mention
   (empty data, double submit, lost connection...), and add each to the task that owns the code.
4. Order: no cycles, no task needing something produced later.
5. Proportion: a plan longer than the code it describes is too detailed.

Decide routine questions yourself and state the assumption.
