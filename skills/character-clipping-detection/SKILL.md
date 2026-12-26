---
name: character-clipping-detection
description: "Detect hair, beard, clothing and accessory penetration on characters across poses, visemes and animation frames, not only in the rest pose."
version: "1.0.0"
triggers: ['clipping', 'penetration', 'hair cards', 'beard', 'clothing', 'poke-through']
roles: [technical-artist, visual-qa]
---

# Character clipping detection

Clipping hides in poses nobody renders. Check the extremes, not the bind pose.

## Pose set
- Rest/bind, every animation clip sampled (contact sheet), extreme range-of-motion poses (arms up,
  arms crossed, crouch, head turned and tilted), and for faces every viseme and expression.

## Automated checks (where the engine or DCC allows)
- Bake the skinned meshes per sampled frame and test outer layers (cloth, hair, beard, armour) against
  the body: count vertices of the outer layer inside the body mesh (ray parity or signed distance) and
  report the max penetration depth per region.
- Hair/beard: strand roots must stay on the skin; tips must not enter the neck, chest or clothing;
  moustache must follow the lip during speech; no strands disappear (culling, bounds).
- Bounds: skinned renderer bounds must cover the animated mesh, otherwise parts vanish at screen edges.

## Visual checks
- Renders from front, 3/4, side and back for each risky pose, close-up 0.5 m and gameplay distance.

## Output
- Table: pose/frame, layer, region, max depth (mm), image. Zero tolerance in close-up dialogue framing;
  state the tolerance used for distant gameplay framing.
