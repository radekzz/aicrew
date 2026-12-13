---
name: expo
description: Expo
version: "1.0.0"
triggers: [expo, 'mobile app']
adapters: [react-native]
---

# Expo

- Use the managed workflow and `npx expo install` for SDK-compatible versions.
- Provide `react-native-web` when a web preview is useful for automated visual checks.
- Never run `eas submit`/store publishing - it requires explicit authorization.
