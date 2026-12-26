---
name: gamedev-vfx-impact
description: "Make hits and effects land with layered timing, hit-stop, controlled shake and efficient particles."
version: "1.0.0"
triggers: ["vfx", "particles", "impact", "hit", "explosion", "screen shake", "game feel", "juice", "destruction"]
roles: ["game-developer", "technical-artist", "graphics-engineer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-vfx-impact
---

# Impact and effects

Weightless combat is a timing problem. One hit is about 250 ms:

| Time | Layer |
|---|---|
| 0 ms | damage applied, flash at the contact point, sound transient, hit-stop starts |
| 0-60 ms | spray or slash along the hit normal; the biggest visual peaks here |
| 40-140 ms | debris, decelerating shockwave |
| 80-200 ms | decaying camera shake |
| after 150 ms | sound tail, particles fade, decal stays 5-20 s |

- Hit-stop: light 35-50 ms, medium 60-75, heavy 90-130, never above 150. Freeze attacker and target rather than
  global time where possible; always restore it, using unscaled time. Not for damage over time.
- Shake along the hit direction with smooth noise and exponential decay, not random jitter.
- Three well-timed layers beat six simultaneous bright ones: when adding a layer, remove one.
- Blocked, missed and critical hits must look different.

## Destruction
- Fracture at author time, not at impact. Vary chunk sizes; 8-25 chunks for a prop, 40-80 for a structure.
- Seed the randomness; despawn or merge chunks after they settle.

## Cost
- Pool effects. Limit large transparent particles: overdraw is the usual cost.
- Warm up effect shaders at load to avoid a hitch on first use.

## Done when
- A 60 FPS capture was stepped frame by frame and each layer can be named.
- The effect reads on bright and dark backgrounds.
- Frame time at the worst case is within budget.
- Settings to reduce effects and shake exist and work.
