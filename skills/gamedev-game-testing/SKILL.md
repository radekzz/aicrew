---
name: gamedev-game-testing
description: "Test games in layers: pure logic, state machines, headless scene runs, asset checks and visual regression."
version: "1.0.0"
triggers: ["game", "unity", "unreal", "godot", "playtest", "gameplay"]
roles: ["qa-engineer", "regression-tester", "game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-game-testing
---

# Game testing

Test from the bottom up:
1. **Pure logic** (ms): damage, inventory, economy and level rules in plain classes with no engine types.
2. **State machines**: transitions, guards and emitted events; test at, one below and one above each threshold.
3. **Headless integration**: boot the real scene, assert expected objects, valid initial state and one scripted
   action producing one state change. Require exit code 0 AND a log without errors.
4. **Visual regression**: fixed camera, light, seed and resolution; compare with a stored reference within a
   documented tolerance, shape before colour. Update a reference only for an intended change.

## Loop test for every gameplay system
Known start state -> scripted action -> assert state -> assert the feedback event -> clean teardown.
Break the rule on purpose once: a test that cannot fail proves nothing.

## Asset checks before any visual test
- Height within 2 % of target, origin at the base, nothing outside the intended bounds.
- Triangle and material counts within budget, no NaN vertices or zero-area faces, no missing textures.

## Playability
- Every level can be completed by an automated run (debug or skip hooks are allowed for tests).
- Run at least one scripted agent that does NOT follow the designer's route, three times, and assert a number that
  proves the objective matters (damage taken, shots that hit, resource moved).

Avoid tests of frame-perfect visuals or of the engine itself. If logic cannot be tested without the engine, extract it.
An engine that could not run means the check was not executed, never that it passed.
