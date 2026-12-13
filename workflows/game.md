---
id: game
name: Game development (Unity / Unreal)
description: Sequential engine work (one task at a time, the editor holds project locks), long agent timeouts and engine-aware preferences.
settings:
  maxParallelTasks: 1
  autonomy:
    maxTaskAttempts: 4
    maxReviewCycles: 3
    maxQualityCycles: 4
    maxAcceptanceCycles: 2
    maxTasks: 30
    agentTimeoutMinutes: 90
---

# Game workflow

Unity and Unreal projects cannot be safely edited by several editor instances at once, so implementation runs sequentially. Quality evidence comes from the engine adapters (batch-mode compilation, EditMode/PlayMode tests, builds, screenshots where available). Missing engines or licences are reported as `blocked`, never as passed.
