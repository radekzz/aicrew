---
name: game-design
description: Game design
version: "1.0.0"
triggers: [game, level, puzzle, gameplay, menu]
adapters: [unity, unreal]
---

# Game design

- Define the core loop, win/lose conditions and progression explicitly.
- Every level must be completable; provide a debug/skip mechanism usable by automated tests.
- Menus: start, pause, settings (volume), quit; completion screen with restart.
