---
name: systematic-debugging
description: "Find the root cause before fixing a bug, failing test or broken build."
version: "1.0.0"
triggers: ["bug", "fix", "failing test", "crash", "error", "regression", "flaky"]
roles: ["backend-developer", "frontend-developer", "mobile-developer", "database-engineer", "devops-engineer", "regression-tester"]
license: MIT
# Shortened and adapted for the studio (changed from the original).
source: skill-library/superpowers/systematic-debugging
---

# Systematic debugging

No fix without a root cause.

## 1. Investigate
- Read the complete error and stack trace, including line numbers and codes.
- Reproduce it reliably. If you cannot, gather more data instead of guessing.
- Check what changed: diff, dependencies, configuration, environment.
- In multi-component systems, log what enters and leaves each boundary and run once to see WHERE it breaks. Never
  print secret values.
- Trace a bad value back to where it originates; fix it there, not where it surfaces.

## 2. Compare
- Find similar working code in the repository and list every difference, however small.

## 3. Test one hypothesis
- State "X is the cause because Y". Make the smallest change that tests it, one variable at a time.
- Wrong? Undo it and form a new hypothesis. Do not stack fixes.

## 4. Fix
- Write a failing test that reproduces the bug, then make one fix at the cause.
- No unrelated refactoring. Run the new test and the whole suite.
- After three failed fixes, stop: the design is probably wrong. Report the evidence and propose a different approach
  instead of a fourth patch.

## Flaky tests
- Replace fixed sleeps with waiting for the actual condition, with a timeout.
- Look for shared state, test order, time, randomness and unclosed resources. Do not just add retries.

## Not acceptable
- "Probably X, let me change it", several changes at once, weakening or skipping the failing test, swallowing the
  error.
- Blaming the environment without evidence. If it really is external, document it and handle it with a timeout,
  retry or clear message.

Report: cause in one sentence, the fix, and the test that proves it.
