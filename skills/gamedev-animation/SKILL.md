---
name: gamedev-animation
description: "Rig, skin, time and retarget characters without sliding feet, pops or collapsing joints."
version: "1.0.0"
triggers: ["animation", "rig", "rigging", "skinning", "walk cycle", "mixamo", "retarget", "animator"]
roles: ["technical-artist", "game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-animation
---

# Character animation

Fix problems in this order: rig, timing, foot planting.

## Rig and skin
- Create every needed joint before keyframing; adding one later invalidates clips. Stable names (`thigh_L`).
- At most 4 weights per vertex, normalised, no unweighted vertices.
- Rigid parts (armour, buckles) follow one bone 100 %. Test elbow, knee, shoulder and hip at 90 degrees.

## Timing
| Motion | Duration |
|---|---|
| Idle breath | 2.5-4 s loop |
| Walk, 2 steps | 0.9-1.2 s |
| Run | 0.6-0.8 s |
| Attack windup | 0.20-0.45 s, longer = heavier |
| Hit reaction | 0.15-0.30 s |

A walk needs contact, down, pass and up poses per step. Crossfade 0.10-0.20 s for responsive movement,
0.20-0.30 s for heavy characters.

## No sliding feet
- speed = 2 x step length / cycle time. Controller speed and clip must agree: use root motion or scale playback.
- Changing the movement speed without the clip is the usual cause of a "wrong" walk.

## Retargeting
- Share bone names and hierarchy. Transfer rotations, then correct root height.
- Check extremes (jump apex, crouch, full swing) for hip drift, foot sinking and overextended arms.
- Keep the source clip untouched.

## Done when
- First and last frame of a loop match; planted feet stay within 5 mm of the ground.
- Attached props stay attached through the whole range.
- Exported clip names and counts match, checked by re-importing.
- Frames were sampled across every clip in the engine; a rest pose proves nothing.
