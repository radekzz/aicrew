---
id: prototype
name: Fast prototype
description: Smaller plans and fewer repair cycles to save subscription quota. Use for spikes, demos and throwaway experiments.
settings:
  maxParallelTasks: 3
  autonomy:
    maxTaskAttempts: 3
    maxReviewCycles: 1
    maxQualityCycles: 2
    maxAcceptanceCycles: 1
    maxTasks: 10
    agentTimeoutMinutes: 30
---

# Fast prototype workflow

Same phases as the standard workflow, with tighter limits: at most 10 planned tasks, one review cycle per task and two quality cycles. Quality gates are still evidence based; a prototype that fails a required gate is reported as failed, not delivered as passing.
