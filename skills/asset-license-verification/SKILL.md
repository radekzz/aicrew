---
name: asset-license-verification
description: "Verify and record the licence of every third-party asset (models, textures, audio, fonts, code) before it enters the project; block anything unclear."
version: "1.0.0"
triggers: ['license', 'licence', 'asset', 'cc0', 'cc-by', 'credits', 'third-party']
roles: [technical-artist, acceptance-reviewer, integration-manager, game-developer]
---

# Asset licence verification

## Before download or import
- Identify the exact source page and author. Read the licence text on that page, not a summary.
- Allowed by default: CC0, CC-BY (with attribution), MIT/Apache/BSD for code, OFL for fonts, licences the
  project owner explicitly approved (e.g. a store EULA for purchased assets).
- Block and ask: NC (non-commercial), ND (no derivatives) when the asset will be modified, unknown,
  "free for personal use", editorial-only, scraped or re-uploaded content, AI-generated content when the
  project forbids it.
- Do not use paid assets or paid services unless the owner approved that purchase.

## Record
- One line per asset in the project's CREDITS file next to the asset and in the in-game credits when
  attribution is required: name, author, source URL, licence, date, what was changed.
- Keep the licence text or a link to it; keep original archives out of the repository if they are large.

## Review
- Diff new files against credits: any new third-party file without a credits entry fails the gate.
- Report: asset, licence, attribution status, problems. Status `blocked` when a licence is unclear.
