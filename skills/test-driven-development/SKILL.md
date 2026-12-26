---
name: test-driven-development
description: "Write a failing test first, then the minimal code, then refactor."
version: "1.0.0"
triggers: ["tdd", "unit test", "tests first", "test coverage"]
roles: ["backend-developer", "frontend-developer", "mobile-developer", "database-engineer", "game-developer", "qa-engineer", "regression-tester"]
license: MIT
# Shortened and adapted for the studio (changed from the original).
source: skill-library/superpowers/test-driven-development
---

# Test-driven development

For features, bug fixes and behaviour changes. Not needed for configuration, generated code or pure styling.

1. **Red**: write one small test for one behaviour, named after that behaviour. Run it. It must fail because the
   behaviour is missing, not because of a typo or import error. A test that passes at once proves nothing new.
2. **Green**: write the simplest code that passes. No extra options or features.
3. **Refactor**: remove duplication and improve names while tests stay green.
4. Repeat with the next behaviour.

If code was already written without a test, prove the test: break the behaviour temporarily, see the test fail,
then restore it.

## Good tests
- Before writing one, name the production change that would make it fail.
- Assert real behaviour and results, never that a mock was called when the result can be checked.
- Mock only external boundaries (network, time, paid services), and know the side effects you are replacing.
- Cover empty, invalid, boundary and error cases, not only the happy path.
- No test-only methods in production classes; put helpers in test utilities.
- Deterministic: no real time, random order or shared state between tests.

## Bug fixes
Reproduce the bug with a failing test first. It proves the fix and prevents a return.

## When it is hard
- Hard to test usually means hard to use: simplify the interface or inject the dependency.
- Do not know where to start: write the assertion first, then the call you wish existed.

## Before finishing
- Run the project's whole test command, not only your file.
- Report every failure by name, including ones you did not cause.
- Never weaken, skip or delete a failing test to get a green run.
