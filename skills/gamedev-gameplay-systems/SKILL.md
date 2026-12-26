---
name: gamedev-gameplay-systems
description: "Design and implement enemies, combat, inventory, waves and progression as testable systems."
version: "1.0.0"
triggers: ["enemy", "enemies", "combat", "inventory", "wave", "crafting", "boss", "health", "damage"]
roles: ["game-developer"]
license: Apache-2.0
# Shortened and adapted for the studio (changed from the original).
source: skill-library/agent-foundry/gamedev-gameplay-systems
---

# Gameplay systems

- Before coding, write for each system: PURPOSE (the decision the player makes), INPUTS, minimal STATE, RULES in
  evaluation order, FEEDBACK (how the player knows the state changed).
- One self-contained script per system: it owns its state, emits events instead of reaching into other systems,
  and exposes a one-line debug state readout.
- A finished state must not fire again (no second "destroyed" event). Test exactly at, just below and just above
  every threshold.
- Damage: three visible stages (intact / damaged / critical) read better than a bare health number.

## Enemies
- 1-10 smart agents: small FSM + navmesh. 10-100: steering + local avoidance. 100+: flow field.
- Keep only states with distinct behaviour (idle, patrol, alert, chase, attack, stunned, dead); the rest are flags.
- Check the navmesh from many spawn points: disconnected islands are common.
- Telegraph every attack for 0.4-1.2 s and confirm every hit that lands.

## Carry, snap, attach
- Use hysteresis: attach below 0.30 m, detach above 0.55 m. One threshold flickers.
- A carried object must not collide with its carrier; drop it on the ground, never inside geometry.

## Balance and data
- Derive numbers from a written target: time to kill x player DPS = enemy HP; windup and hits-to-die likewise.
- Keep balance values, items and enemy definitions in data (ScriptableObject or JSON). Build UI from item
  definitions, never from hardcoded slots.

## Done when
- One automated loop test per system: known start state, scripted action, assert the new state AND the feedback
  event, clean teardown.
- The test fails when a rule is broken on purpose.
