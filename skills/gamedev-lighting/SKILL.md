---
name: gamedev-lighting
description: "Light game scenes so form reads, moods match and shadows stay in budget."
version: "1.0.0"
triggers: ["lighting", "light", "shadow", "night", "flashlight", "mood", "hdrp", "urp"]
roles: ["graphics-engineer", "technical-artist"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-lighting
---

# Lighting

- Fix wrong albedo first: lighting amplifies a bad material.
- Start with KEY (30-45 degrees off camera, above), FILL (opposite, 1/4-1/2 of the key), RIM (behind, above,
  cooler). A rim light is the cheapest fix for a flat subject.
- Key:fill ratio sets the mood: 2:1 soft daylight, 4:1 dramatic, 8:1 and above horror or noir.
- Scale light energy with distance squared, or place lights as multiples of the subject's height.

## Diagnose
| Looks | Likely fix |
|---|---|
| Flat | raise the key:fill ratio |
| Subject merges with the background | add a rim, change the background value |
| Muddy | make the fill cooler than the key |
| Washed out | lower exposure, not only light energy |
| Black holes in shadow | add a little sky or ambient light |

View it in greyscale: if form disappears, colour was hiding a lighting problem.

## Match a reference
Read five values from it: key direction, key height, contrast ratio, warm/cool split, ambient level. Reproduce
those, then reduce contrast until the scene is playable.

## Shadow budget
- Real-time shadows for the hero and nearby objects, baked lighting for static architecture, contact or blob
  shadows for distant props.
- Disable shadow casting on objects that are small on screen, far away or never lit.
- Fix aliasing with map resolution and shadow distance, not by blurring.

## Presets
Store day, dusk, night etc. as complete data: key, fill, ambient, fog and exposure. A dimmed day is not a night.

## Done when
- Form reads in greyscale and the subject separates at the longest gameplay distance.
- The darkest playable area is still navigable; no acne or detached shadows at the gameplay camera.
- Frame time with shadows is measured and within budget.
