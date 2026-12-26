---
name: gamedev-audio-wire
description: "Connect licensed sounds and music to gameplay events with clear mixing."
version: "1.0.0"
triggers: ["audio", "sound", "music", "sfx", "footsteps", "voice"]
roles: ["game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-audio-wire
---

# Wiring game audio

- List events from the gameplay spec first: footstep, primary action, hit confirmed / blocked / missed, damage taken,
  dangerous attack telegraph, success, failure, UI move and confirm.
- Attach sound to the event the gameplay system already emits, on the same frame. No parallel timers. If the event
  does not exist, add it to the system.
- Keep a manifest with one row per file: file | event | source URL | licence | changes | loop. "Free" is not a
  licence. A file without a row must not ship.
- Never invent a source or licence. If no suitable licensed file is available, report it.

## Hits
Three layers start together: transient (impact), body (material: wood, flesh, metal), short tail. Vary pitch and
sample slightly on frequently repeated sounds.

## Mix
- Separate buses for music, effects, UI and voice, each with a saved volume setting (logarithmic slider).
- Loudness order: telegraphs and hits, then UI, then footsteps.
- Duck music under telegraphs and voice. No clipping on the master in a busy fight.
- Limit simultaneous voices and pool audio sources.

## Music
- One cue per game state (menu, explore, fight, victory), changed by the state with a short fade. Never two full
  tracks at once. Silence is better than a random loop.

## Done when
- Every telegraph and confirmed hit has a sound on its frame (assert the event in a test).
- Loops have no click at the join; pause and scene changes stop or fade sounds correctly.
- With effects muted, note what the player can no longer judge.
- Every shipped file has a manifest row.
