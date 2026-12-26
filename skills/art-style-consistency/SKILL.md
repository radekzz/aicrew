---
name: art-style-consistency
description: "Keep every asset in one visual style: art bible, palette, material response, texel density, detail level and lighting response checked side by side."
version: "1.0.0"
triggers: ['art style', 'style guide', 'art bible', 'consistency', 'look and feel']
roles: [visual-qa, technical-artist, graphics-engineer, ui-ux-designer]
---

# Art style consistency

## Art bible (one page, kept in the project)
- Target references (3-6 images) and what each one is a reference for.
- Palette and value ranges per material class (skin, cloth, metal, stone, foliage), saturation limits.
- Material response: roughness/smoothness ranges, metalness rules, no "plastic" skin, wet vs dry.
- Texel density target (px/m) for hero, standard and background assets; detail-map usage.
- Shape language and proportion rules; level of wear and dirt.
- Lighting/grading the assets are judged under.

## Check every new asset
- Render it next to two approved assets of the same class, same light and camera.
- Measure texel density, mean albedo per material, roughness distribution; compare with the bible.
- Flag "asset-store look": mismatched sharpness, foreign palette, inconsistent wear, different scale.

## Output
- Pass/fail per rule with the side-by-side image. Update the bible only through the art director role,
  never silently to make an asset pass.
