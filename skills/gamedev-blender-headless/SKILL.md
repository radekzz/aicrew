---
name: gamedev-blender-headless
description: "Build, measure, render and export assets with repeatable headless Blender scripts."
version: "1.0.0"
triggers: ["blender", "bpy", "procedural", "3d model", "export"]
roles: ["technical-artist"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-blender-headless
---

# Blender headless

Treat the scene as build output: a wrong shape is a changed constant and a re-run.

`blender -b --factory-startup --python build.py -- --out out/asset.glb` (your arguments follow `--`).

## Script structure
1. Parameters on top, in metres, named by role. 2. Pure geometry helpers. 3. `build()` that clears the collection it
owns, then rebuilds, so it is safe to repeat. 4. `report()` printing measured height, width, triangles, objects.

- 1 unit = 1 m, +Z up, character faces -Y, origin on the ground between the feet or at the prop's base.
- Exit non-zero on failure (`--python-exit-code 1`); save the .blend explicitly.

## Traps
- `ob.bound_box` is stale after mesh edits: measure the evaluated mesh from the depsgraph.
- `v.co` is local. Taper around the feature's own centre, not the world origin.
- Build a part at the local origin, rotate the mesh, then set `ob.location`. Moving vertices and then rotating the
  object swings it away.
- Lofted rings need equal vertex counts.
- Prefer the data API over `bpy.ops`, which depends on selection and mode.
- Enum names change between versions: assign the render engine inside `try/except TypeError`.
- Find shader nodes by `type`, never by name. Colours belong on the Principled BSDF, not `diffuse_color`.

## Compare and export
- Render with transparent film and RGBA from one fixed camera function (85 mm for characters and props).
- Apply scale; export with textures packed or beside the file.
- Re-import the exported file into an empty scene and measure it: size, orientation, materials, triangles, clips.
  A successful exporter exit code proves nothing.
