---
name: aaa-visual-quality-gate
description: "Accept a visual asset or scene only when measurable visual criteria pass on rendered evidence; otherwise fail or block it."
version: "1.0.0"
triggers: ['aaa', 'visual quality', 'art review', 'character model', 'creature', 'render review']
roles: [visual-qa, acceptance-reviewer, technical-artist, orchestrator]
---

# AAA visual quality gate

A visual task is never "done" because it compiles, exports or looks fine in a viewport. It passes this
gate only on rendered evidence judged against written criteria.

## Before work starts (criteria)
- Write 4-8 acceptance criteria that can be checked on an image, e.g. "no visible seam at the neck in
  front / 3/4 / side views", "hairline tapers over >= 4 mm, no ruler-straight edge", "silhouette readable
  at 15 m at night with flashlight".
- Name the reference (photo, approved asset, competitor screenshot) every criterion is judged against.
- Fix the evidence set: camera list (front, 3/4, side, back, close-up 0.3-0.5 m, gameplay distance),
  lighting list (day, shade, night + flashlight, fog), motion clips to sample.

## Evidence
- Renders must come from the real target (engine build or playtest scene), not only from the DCC tool.
- Same cameras and light for before/after so differences are attributable.
- Motion: sample frames across each clip (see animation-video-review); a still pose proves nothing about
  deformation.

## Scoring
- Score each criterion pass/fail with the image file name as proof. Optionally a weighted 0-10 score per
  area (silhouette, proportions, materials, detail at distance, close-up, motion, integration).
- Any single blocking defect (clipping, seam, stretched texture, floating part, broken deformation,
  placeholder material) = `failed`, whatever the average.

## Result
- Report gate status using the studio values only: `passed`, `failed`, `not_applicable`,
  `not_executed`, `blocked`. Missing evidence is `not_executed`, never `passed`.
- List remaining defects honestly with their images, even when the gate passes.
- The implementer may not grade its own work as final; an independent reviewer signs the gate.
