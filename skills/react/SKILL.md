---
name: react
description: React web application practice
version: "1.0.0"
triggers: [react, vite, spa, frontend, 'web app', 'web application', dashboard, kanban]
adapters: [react]
---

# React web application practice

- Vite + React + TypeScript is the default stack for SPAs; Next.js only when SSR/SEO is required.
- Components: function components + hooks; colocate state; lift only when shared.
- Data fetching: a small typed API client; handle loading, empty and error states explicitly.
- Styling: Tailwind CSS (or CSS modules) with a consistent spacing/typography scale; responsive from 360px to 1440px.
- Accessibility: semantic elements, labels for inputs, focus states, keyboard navigation, contrast >= 4.5:1.
- Tests: Vitest + @testing-library/react for components (jsdom), Playwright for e2e of critical flows.
- `npm run dev` must print the local URL; `npm run build` must succeed with zero type errors.
