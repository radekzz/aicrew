---
name: gamedev-unity-pipeline
description: "Import models into Unity at the right scale, axis and materials, with sound prefabs and verified builds."
version: "1.0.0"
triggers: ["prefab", "fbx", "gltf", "glb", "import", "urp", "hdrp", "scriptableobject"]
roles: ["game-developer", "technical-artist"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-unity-pipeline
---

# Unity asset pipeline

## Import
- Unity is Y up, +Z forward, 1 unit = 1 m. FBX: Scale Factor 1, Convert Units on, Bake Axis Conversion on.
- Normals: Import. Tangents: Mikktspace. Rig: None for props, Generic or Humanoid for characters.
- Commit every asset together with its `.meta`.
- Compare the size with a 1x1x1 cube in a scene. Fix wrong size in the importer, never with Transform scale.

## Materials
- Blender node graphs do not survive FBX: rebuild with the Lit shader of the project's pipeline.
- Smoothness = 1 - roughness. Normal maps use the Normal Map type; only colour textures are sRGB.
- One shared material per surface family, not one per object. Pink means a shader from another pipeline.

## Prefabs
- Root with scale 1 holds gameplay components and collider; the imported model is a visual child without logic.
- Attachment points are empty children referenced by serialized fields, not found by path.
- Use simplified colliders.

## Data
- Items, enemies and balance live in ScriptableObjects. Copy runtime state: edits made in Play mode persist.

## Build and verify
`<Unity> -batchmode -quit -projectPath <path> -logFile build.log -executeMethod BuildScript.Perform`

- Exit code 0 AND no `error CS` or failed build result in the log.
- Launch the built player and check its log for missing references; a successful build can still be broken.
- Keep `UnityEditor` code in Editor folders or behind `#if UNITY_EDITOR`.
- Report a missing editor version, module or licence as a blocker.
