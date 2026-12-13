---
name: nodejs
description: Node.js backend & tooling
version: "1.0.0"
triggers: [node, nodejs, express, fastify, api, backend, server, rest, cli]
adapters: [nodejs]
---

# Node.js backend & tooling

- Prefer Fastify or Express with schema validation; return consistent JSON errors.
- Config via env vars with safe defaults for local dev; never commit secrets; provide `.env.example`.
- Persistence: SQLite (better-sqlite3 / node:sqlite / Prisma+SQLite) for local-first apps; migrations run on startup.
- Auth: hash passwords with bcrypt/argon2 or scrypt; sessions via httpOnly cookies or signed JWT with expiry.
- Integration tests: start the app in-process (e.g. `fastify.inject` or supertest) against a temp database.
