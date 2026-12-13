---
name: typescript
description: TypeScript conventions
version: "1.0.0"
triggers: [typescript, ts, tsx, node, react, vite, next]
adapters: [nodejs, react, react-native]
---

# TypeScript conventions

- `strict: true`; no `any` unless justified in a comment; prefer `unknown` + narrowing.
- Validate all external input (HTTP bodies, env, files) at the boundary (zod/valibot).
- Keep modules small and pure where possible; side effects at the edges.
- `tsc --noEmit` must pass; add a `typecheck` script.
- Tests with Vitest (`vitest run` in CI). Name files `*.test.ts` next to the code or under `tests/`.
