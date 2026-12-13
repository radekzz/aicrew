---
name: blender
description: Blender automation
version: "1.0.0"
triggers: [blender, '3d model', 'asset pipeline', gltf, fbx]
adapters: [blender]
---

# Blender automation

- Run Blender headless: `blender -b --factory-startup --python script.py`.
- Keep scripts idempotent; export glTF/FBX into a dedicated output folder; never overwrite source .blend files.
