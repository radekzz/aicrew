---
name: gamedev-performance
description: "Meet frame budgets by measuring first, then fixing the largest cost: draw calls, LOD, shadows, memory."
version: "1.0.0"
triggers: ["game", "unity", "unreal", "godot", "frame rate", "fps", "draw calls", "lod"]
roles: ["performance-engineer", "graphics-engineer", "game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-performance
---

# Game performance

1. **Budget** from the target: 60 FPS = 16.7 ms, keep 10-15 % headroom. Starting points for desktop: about 200 draw
   calls, 1-3 M visible triangles, 60 shadow casters, 1.5 GB textures. Mobile is several times lower.
2. **Measure** on the target hardware, at the worst viewpoint, using the worst frame rather than the average.
3. **Classify**: lower the resolution. Faster means GPU-bound; unchanged means CPU-bound. Then disable shadows,
   particles, physics one at a time to find the largest cost.
4. **Fix the largest cost**, measure again, record both numbers. No before/after number, no claimed improvement.

## Draw calls
- Atlas and share materials, instance repeated props, merge static meshes by material in spatial chunks. Merging a
  whole level defeats culling.
- Occlusion culling; distance culling for small props.

## Detail by size on screen
| Pixels | Detail |
|---|---|
| under 32 | billboard or nothing |
| 32-128 | low-poly, flat material, no shadow |
| 128-512 | medium mesh, full material |
| over 512 | full detail and real shadows |

- Usually three LODs, switched by screen coverage. Compare the lowest LOD's silhouette with the original: a changed
  outline pops. Shadows may use a lower LOD.

## CPU and memory
- No per-frame allocations in hot paths; pool projectiles and effects; cache lookups made in Update.
- Load and compile shaders and assets before gameplay to avoid first-use hitches.

## Done when
- Worst frame is within budget and a 60 s run has no spike above twice the average.
- The image was compared before and after: speed gained by visible damage must be stated.
