---
name: gamedev-texture-authoring
description: "Author PBR textures with varied roughness, correct scale, seamless tiling and packed atlases."
version: "1.0.0"
triggers: ["texture", "material", "pbr", "roughness", "normal map", "atlas", "uv", "baking"]
roles: ["technical-artist", "graphics-engineer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-texture-authoring
---

# Texture authoring

"Looks like plastic" is almost always a roughness problem.

- Vary roughness at the scale of the object (patches, wear, handling), not as pixel noise.
- Typical roughness: cloth 0.85-0.95, leather 0.45-0.65, skin 0.45-0.60, worn metal 0.30-0.45, polished metal
  0.05-0.20. Metallic is 0 except on real metal.
- No pure black or pure white in albedo; sample colours from the reference.
- Maps derived from albedo add detail only. Segment by material first, then derive roughness and normals per region.
  Real AO needs a bake.
- Colour space: sRGB for albedo only; normal, roughness, metallic, AO and mask maps are linear.
- Unity Lit uses smoothness = 1 - roughness.

## Scale
- Choose a texel density (e.g. 512 px/m) and hold it: tiling = object size in m x density / texture size in px.
- A large wall and a small crate must not share the same feature size.

## Tiling
- Compare the step across the wrap edge with the average step between interior neighbours: about 1.0 is seamless,
  above 1.6 shows. Offset by half, repair the seam, offset back.

## Atlas and baking
- 4-8 px gutters, consistent density and grain direction, more than 70 % used. One atlas per kit saves draw calls.
- Bake procedural detail to the low-poly UVs at the target density; keep the procedural source.

## Done when
- Tiling was checked numerically and density matches physical size.
- The material was viewed under the game's lighting, close up and at gameplay distance, not only in a studio scene.
- Every downloaded texture has a recorded licence.
