---
name: autonomous-iteration-loop
description: "Run an evidence-driven fix-and-review loop with an iteration limit: render, independent review, fix one cause, re-render, and stop as blocked when the limit is reached."
version: "1.0.0"
triggers: ['iterate', 'iteration', 'polish', 'fix loop', 'review loop']
roles: [orchestrator, technical-artist, visual-qa, game-developer, graphics-engineer]
---

# Autonomous iteration loop

## Setup
- Acceptance criteria and evidence set from aaa-visual-quality-gate.
- An iteration limit (e.g. 6) and a time budget per iteration. Save a checkpoint (files + notes) after
  every iteration so a crash resumes from the last good state.
- The implementer and the reviewer are different agents or at least different passes with fresh context.

## Each iteration
1. Produce evidence with the same cameras/light as the previous iteration.
2. Review against the criteria; rank discrepancies by visual impact.
3. Pick ONE root cause (not a symptom) and fix it. Prefer the smallest change that addresses it.
4. Re-render and compare before/after side by side. If the change made something else worse, revert.
5. Log: iteration number, cause addressed, files changed, evidence paths, remaining defects.

## Stop conditions
- All criteria pass with independent sign-off -> `passed`.
- Limit reached, or the same defect survives 2 different fixes -> `blocked`, with the evidence and a
  concrete proposal (needs a better source asset, a human decision, a different technique).
- Never present an unverified intermediate result as finished. Never loosen a criterion silently.
