---
name: gamedev-visual-artifacts
description: "Diagnose shimmer, banding, shadow acne, light leaks, ghosting, popping and stutter by isolation."
version: "1.0.0"
triggers: ["artifact", "flicker", "shimmer", "banding", "shadow acne", "light leak", "ghosting", "z-fighting", "popping", "stutter", "jitter"]
roles: ["graphics-engineer", "visual-qa", "technical-artist"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-visual-artifacts
---

# Visual artifacts and stutter

Find the single cause; never hide an artifact with blur, fog or post-processing.

1. Reproduce at a fixed camera. Classify: still image, camera motion, object motion, or first time seen only.
2. Toggle ONE thing at a time: anti-aliasing, AO, reflections, GI, fog, shadows, post. Use the engine's debug views
   (Unity Frame Debugger / Rendering Debugger; Godot buffer views).
3. Fix the cause, then re-check the same camera and motion, and other viewpoints.
4. Compare frame time before and after. For stutter use the WORST frame, not average FPS.

| Symptom | Usual cause | Fix |
|---|---|---|
| Distant textures crawl | no mipmaps | mipmaps + anisotropic filtering |
| Stripes on lit surfaces | shadow bias too low | raise normal bias first |
| Blocky near shadows | shadow distance too long | shorten it, tune cascades |
| Light through walls | walls thinner than the GI cell | thicken walls, bake interiors |
| Halos, AO fading at screen edge | screen-space limits | smaller radius, baked AO, probes |
| Trails behind moving objects | temporal AA without motion vectors | write motion vectors, tune TAA |
| Surfaces fight when moving | coplanar faces, near plane too small | separate faces, raise the near plane |
| Hitch when an effect first appears | shader compilation | warm up variants at load |
| Jitter at high refresh rate | physics rate differs from render rate | interpolation |
| Pink material (Unity) | shader for another render pipeline | convert the material |

Name the confirmed cause in the report. An artifact you did not re-check in motion is not fixed.
