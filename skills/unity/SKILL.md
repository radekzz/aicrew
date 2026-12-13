---
name: unity
description: Unity game development
version: "1.0.0"
triggers: [unity, 'c#', game, fps, first-person, puzzle, '3d game', '2d game']
adapters: [unity]
---

# Unity game development

- Scripts in `Assets/Scripts`, editor tooling in `Assets/Editor`. Use assembly definitions (asmdef) for game code and tests.
- Create scenes, prefabs and materials through **Editor scripts executed in batch mode** (`-executeMethod`), never by hand-writing `.unity`/`.prefab` YAML or binary assets.
- Provide a `BuildScript` editor class (BuildPipeline.BuildPlayer) and list scenes explicitly.
- Edit Mode tests for pure logic (Unity Test Framework / NUnit), Play Mode tests for interactions.
- Use the new Input System only if the package is installed; otherwise legacy Input Manager.
- Detect missing editor versions or licensing and report them as blockers.
