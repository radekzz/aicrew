---
id: thorough
name: Thorough / production
description: More review, quality and acceptance cycles and a larger task budget for production-grade or complex multi-component projects.
settings:
  maxParallelTasks: 3
  autonomy:
    maxTaskAttempts: 5
    maxReviewCycles: 4
    maxQualityCycles: 6
    maxAcceptanceCycles: 3
    maxTasks: 60
    agentTimeoutMinutes: 60
---

# Thorough workflow

For complex applications. Allows larger plans (up to 60 tasks), more repair cycles and longer agent sessions. Uses noticeably more subscription quota; the scheduler still respects provider cooldowns and worker resource limits.
