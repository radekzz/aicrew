---
name: gamedev-verification
description: "Accept game builds and assets only on observed behaviour, not on exit codes or claims."
version: "1.0.0"
triggers: ["game", "unity", "unreal", "godot", "blender", "3d model"]
roles: ["acceptance-reviewer", "visual-qa", "qa-engineer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-verification
---

# Verifying games and assets

Evidence levels: 1 command exited 0; 2 a non-trivial file exists; 3 it loads and its structure is right;
4 behaviour was observed and measured. Accept a feature only at level 4.

| Claim | Check instead |
|---|---|
| Script succeeded | object and triangle counts afterwards |
| Export completed | re-import the file and measure it |
| Render saved | open the image; is the subject visible? |
| No errors | read stderr and the engine log |
| Tests pass | name the test that covers this change |
| Looks right | open the current file at full size |

## Asset
- Height within 2 % of target, correct forward axis, origin at the base, no stray geometry.
- Materials and textures survive the export; triangles within budget.
- Loaded and inspected in the target engine.

## Build
- Clean run without the editor open; exit code 0 and a clean log.
- The built player starts and one full loop works: input -> state change -> visible result.
- Start, pause, win, lose and restart are reachable; levels can be completed.
- Frame time measured on the target.

## Report
- Only numbers that were measured; otherwise write "estimated".
- State each gate with its value, e.g. `silhouette IoU 0.46, needs 0.85: failed`.
- List what was NOT verified and why. A check that could not run is `not_executed`, never `passed`.
- When a passing metric contradicts the image, investigate the metric.
