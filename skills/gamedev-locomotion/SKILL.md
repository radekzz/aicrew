---
name: gamedev-locomotion
description: "Tune character movement: acceleration, jump arcs, coyote time, input buffering and turning."
version: "1.0.0"
triggers: ["movement", "player controller", "character controller", "jump", "platformer", "sprint", "locomotion"]
roles: ["game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-locomotion
---

# Locomotion feel

Every value is a named, tunable parameter.

| Parameter | Typical |
|---|---|
| Max speed | walk/run 3.5-6 m/s, sprint 8-12 |
| Acceleration / deceleration | 20-60 / 25-70 m/s2 |
| Air control | 0.2-0.6 of ground acceleration, never 0 |
| Turn rate | 540-1440 degrees/s |
| Gravity | 20-40 m/s2 |
| Fall gravity multiplier | 1.2-2.0 |
| Coyote time | 0.08-0.15 s |
| Jump buffer | 0.10-0.20 s |

- **Jump**: choose the height, then v0 = sqrt(2 x g x h) and time to apex = v0 / g. Do not guess the velocity.
- Fall faster than you rise; cut upward velocity to about 45 % when the button is released early.
- **Coyote time and jump buffer** fix most "unresponsive controls": count both timers down, jump when both are
  positive, then clear both.
- Move toward the target speed with separate acceleration and deceleration; stop faster than you start.
- Read input per frame, move physics bodies in the fixed step, multiply by delta time exactly once.
- Decouple facing from movement direction when strafing.
- Surface change: blend speed and clip over 0.12-0.20 s, switch footsteps on the first contact afterwards.

## Verify in the engine, not by reading code
- Measured top speed equals the setting; jump apex within 2 % of the target.
- Automated input at known offsets proves the coyote and buffer windows.
- Same result at 30, 60 and 144 FPS.
- No speed gain downhill unless intended; no sticking to walls or steps.
- Animation stride x cadence equals ground speed.
