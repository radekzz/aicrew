---
name: playwright
description: Playwright e2e
version: "1.0.0"
triggers: [e2e, end-to-end, playwright, 'browser test', 'user flow']
adapters: [react]
---

# Playwright e2e

- `@playwright/test` with `webServer` config that starts the app on 127.0.0.1 and a fixed port.
- Use role/label based locators; no arbitrary sleeps; assert visible outcomes.
- Run with `npx playwright test --reporter=line`; Chromium only by default to save resources.
