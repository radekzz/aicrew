---
name: reference-image-comparison
description: "Compare a render with its reference image from a matched camera: silhouette, proportions, palette and detail, with measured differences."
version: "1.0.0"
triggers: ['reference image', 'concept art', 'match reference', 'turnaround', 'likeness']
roles: [visual-qa, technical-artist, acceptance-reviewer]
---

# Reference image comparison

## Match the camera first
- Reproduce the reference framing: focal length (or FOV), camera height, subject distance, orthographic
  vs perspective. A comparison from a different camera is invalid.
- Put reference and render side by side at the same pixel size, plus a 50 % overlay or difference image.

## Measure, then judge
1. Silhouette: threshold both to masks; report IoU and where the outlines diverge (head, shoulders,
   limbs, props).
2. Proportions: ratios that matter for the subject (head : body height, shoulder : hip width, eye line,
   limb lengths). Report each as reference vs render.
3. Palette and value: mean colour / luminance of the main regions (skin, cloth, metal) and contrast
   between them. Note hue shifts caused by grading separately from material colour errors.
4. Detail: list features present in the reference and missing or wrong in the render.

## Output
- A ranked discrepancy list, biggest visual impact first, each with the image crop that shows it.
- Fix one cause per iteration and re-render from the same camera (see autonomous-iteration-loop).
- Never claim "matches the reference" without the side-by-side and the numbers.
