---
name: facial-animation-review
description: "Review facial animation and lip sync: viseme timing against audio, jaw and lip shapes, blinks, eye gaze and expressions in motion."
version: "1.0.0"
triggers: ['lip sync', 'viseme', 'facial animation', 'blendshape', 'blink', 'dialogue']
roles: [visual-qa, technical-artist]
---

# Facial animation review

## Evidence
- Record a real dialogue line in engine with audio, front and 3/4 close-up (0.5-0.7 m, narrow FOV),
  plus the same line at normal conversation distance.
- Sample frames on every phoneme boundary; build a contact sheet labelled with the viseme expected.

## Lip sync
- Closures (M, B, P) visibly close the lips; F/V touches lower lip to teeth; rounded vowels round.
- Timing: mouth leads audio slightly (~30-60 ms), never lags. Report measured offsets.
- Jaw: opening scales with loudness and stress; no snapping between frames; mouth closes in silence.

## Eyes and face
- Blinks every 2-6 s with natural variation; lids follow the eye when looking up or down.
- Gaze: eyes converge on the listener, small saccades; no cross-eyed or wall-eyed frames; eye limits.
- Expressions match the line's emotion; brows and cheeks move, not only the mouth.
- Facial hair, teeth, tongue and eyelashes follow the deformation without gaps or popping.

## Output
- Defects with time code / frame, the expected vs observed shape, and the crop. Say which lines were
  reviewed; one line does not prove the whole dialogue set.
