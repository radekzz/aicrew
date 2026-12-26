---
name: gamedev-debugging
description: "Find the cause of game, engine and asset bugs by reproducing, bisecting and instrumenting."
version: "1.0.0"
triggers: ["bug", "crash", "broken", "not working", "regression", "glitch"]
roles: ["game-developer", "graphics-engineer", "technical-artist"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-debugging
---

# Game and asset debugging

1. Write the repro: smallest steps, expected, actual (exact error or measurement), frequency, last known good.
   If it is not deterministic, fix the reproduction first: suspect timing, stale cache, uninitialised state.
2. Read the whole error, the line above it, and stderr. An engine can exit 0 while printing errors.
3. Bisect: disable half of the changes or scene objects, test, repeat. Never toggle one by one.
4. Print real values and counts before and after the suspicious call, not just "exists".
5. Fix the cause and state it in one sentence. If you cannot, only the symptom is gone.
6. Re-run the repro from a clean start, check neighbouring behaviour, add a test.

## Usual suspects
| Symptom | Check |
|---|---|
| Fix has no effect | stale cache, unreloaded module, old build |
| 100x size, wild rotation | cm vs m, degrees vs radians |
| Model on its side | Z-up vs Y-up import settings |
| Object in the wrong place | local vs world space, unapplied transform |
| Invisible or NaN mesh | division by zero, unnormalised vector or quaternion |
| Some items skipped | collection changed during iteration |

- Unity: Awake/Start order across objects is not guaranteed; static state survives when domain reload is off;
  ScriptableObject values changed in Play mode persist in the editor.
- Blender: `bound_box` is stale after edits, read the evaluated mesh; `v.co` is local; `bpy.ops` depends on context.
- Godot: editor-connected signals break when the target is renamed; check stderr of headless runs.

After three failed fixes, or a fix that touches many unrelated places, stop patching: the decomposition is wrong.
Report bug, cause, fix, proof and what else was checked.
