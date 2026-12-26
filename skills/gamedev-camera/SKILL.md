---
name: gamedev-camera
description: "Build first-person, third-person and top-down cameras with smooth follow, collision and safe shake."
version: "1.0.0"
triggers: ["camera", "first-person", "third-person", "cinemachine", "isometric", "top-down", "fov"]
roles: ["game-developer", "graphics-engineer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-camera
---

# Game camera

| View | Horizontal FOV |
|---|---|
| First person | 90-110 degrees, with a slider |
| Third-person action | 60-75 |
| Cinematic | 40-55 |
| Character showcase | 25-35 |

(Unity's camera field of view is vertical by default: convert.)

## Third person
- Pivot at chest or head, distance 3-5 m, slightly above, shoulder offset 0.3-0.6 m so the crosshair stays clear.
- Smooth independently of frame rate: `t = 1 - exp(-speed * dt)`. `lerp(a, b, 0.1)` per frame is a bug.
- Update after the target moved (LateUpdate or the camera package's own update).
- Deadzone 0.3-0.6 m; look-ahead 0.3-0.8 m driven by velocity, not input.

## Collision
- Sphere-cast from pivot to the desired position, pull in to the hit minus 0.2 m.
- Pull in fast, return slowly. Fade the character when very close. The near plane must not cut geometry.

## Shake
- Trauma model: add on impact, clamp to 0-1, offset = max x trauma^2 x smooth noise, decay over 0.15-0.35 s.
- Always provide a setting to reduce or disable it.

## Cinematics
- Move the camera fast or the subject fast, never both.

## Done when
- The subject is readable at the longest gameplay distance and the crosshair is never blocked.
- No clipping through walls across the playable area.
- Same feel at 30, 60 and 144 FPS.
- FOV and shake settings persist.
