---
name: animation-video-review
description: "Review an animation or gameplay video by sampling frames across the whole clip: pops, sliding feet, interpenetration, timing and readability."
version: "1.0.0"
triggers: ['animation', 'walk cycle', 'mocap', 'video review', 'lip sync', 'run cycle']
roles: [visual-qa, technical-artist, game-developer]
---

# Animation and video review

## Capture
- Record from the engine at the real frame rate (not the DCC preview), with the camera the player sees
  and a clean side camera for gait.
- Extract frames: every frame for clips under 2 s, otherwise >= 8 evenly spaced frames per cycle plus
  frames at contact, passing and peak poses. Build a contact sheet (grid) with frame numbers.

## Check list
- Pops and hitches between frames and at loop seams (first vs last frame).
- Foot sliding: planted foot world position drift during support phase (measure, e.g. <= 3 cm).
- Ground contact: feet or hands below the floor, floating above it.
- Interpenetration: limbs through body, clothing, hair or beard; weapon through hand.
- Joint quality: candy-wrapper wrists, collapsing elbows/knees, shoulder spikes at extreme poses.
- Timing and weight: anticipation, follow-through, playback speed vs movement speed (stride / velocity).
- Readability at gameplay distance: can a player tell the action (attack wind-up, stun, listen)?

## Output
- Defects with clip name, frame number and crop. Quantify where possible (cm of slide, degrees, frames).
- State which clips were not reviewed; do not generalise from one clip to all.
