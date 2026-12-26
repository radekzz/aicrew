---
name: unity-in-game-visual-review
description: "Verify visual work inside the running Unity game: real lighting, post-processing, LOD, distance, day/night and gameplay camera, captured by an automated playtest."
version: "1.0.0"
triggers: ['unity', 'hdrp', 'urp', 'in-game', 'playtest', 'screenshot']
adapters: [unity]
roles: [visual-qa, game-developer, graphics-engineer, technical-artist]
---

# Unity in-game visual review

DCC renders and Scene-view screenshots are not acceptance evidence. Review the asset in the game.

## Capture through an automated playtest
- Use a scripted playtest scenario (batch mode is fine) that loads the real scene, places the asset or
  character, positions the gameplay camera and saves screenshots/frames. Keep it repeatable (fixed seed).
- Render several frames before each capture so temporal effects (TAA, volumetric fog history,
  auto-exposure) settle; otherwise images carry the previous shot.
- Cover: day / shade / night with the player's own light / fog or weather; gameplay distance and
  close-up; every LOD transition distance; moving camera and moving subject.

## Check
- Materials in the real pipeline (shader keywords, missing textures -> pink/grey, wrong colour space,
  normal map strength, smoothness causing plastic or wet look).
- Exposure: blown-out highlights or crushed blacks on the asset; flashlight hot spots at close range.
- LOD popping, shadow acne, light leaks, culling (skinned bounds), z-fighting with the environment.
- Scale and grounding against the player and environment.
- Console errors and warnings during the capture.

## Output
- Screenshot set with names, the scenario command line, PASS/FAIL lines from the playtest log and the
  defect list. If Unity could not run, the gate is `not_executed`, never `passed`.
