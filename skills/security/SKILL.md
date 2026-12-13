---
name: security
description: Secure coding
version: "1.0.0"
triggers: [auth, authentication, login, password, security, api, payment, token, user]
adapters: []
---

# Secure coding

- Validate and sanitise all input; parameterised queries only; escape output.
- Passwords: slow hash (argon2/bcrypt/scrypt) + per-user salt. Rate-limit auth endpoints.
- Sessions: httpOnly + SameSite cookies or short-lived tokens; CSRF protection for cookie auth.
- Secrets only from environment; `.env` git-ignored; `.env.example` documented.
- Least privilege for every user-facing operation (check ownership on every resource access).
