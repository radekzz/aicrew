---
name: verification-before-completion
description: "Claim that work is complete or correct only with fresh evidence."
version: "1.0.0"
triggers: ["acceptance", "verification", "release"]
roles: ["acceptance-reviewer", "regression-tester", "code-reviewer", "integration-manager"]
license: MIT
# Shortened and adapted for the studio (changed from the original).
source: skill-library/superpowers/verification-before-completion
---

# Verification before completion

No claim without fresh evidence.

1. Which command or observation proves this claim?
2. Run it completely, now. An earlier run or a partial check does not count.
3. Read the full output: exit code, failures, warnings, skipped tests.
4. State the result with its evidence. If it does not confirm the claim, say what actually happened.

| Claim | Needs | Not enough |
|---|---|---|
| Tests pass | full run, 0 failures | an earlier run, "should pass" |
| Build works | build exits 0 | clean linter |
| Bug fixed | the original symptom is gone | the code changed |
| Regression test works | fails without the fix, passes with it | it passes once |
| Requirement met | each criterion checked on its own | tests are green |
| Another agent finished | its diff and results inspected | its report |

## Acceptance
- Go through the criteria one by one; attach the evidence (command output, screenshot, file and line) to each.
- Exercise the real feature as a user would, including one invalid input and one failure.
- Check that nothing outside the task changed by accident.
- Look for placeholders, mocked production code, skipped tests and hardcoded results.
- Partial success is a valid report: "4 of 6 criteria pass, 5 fails because ...". "Done" is not.

"Should", "probably" and "seems to" mean it has not been verified. What could not be run is reported as not executed,
with the reason.
