---
name: docker
description: Docker (optional)
version: "1.0.0"
triggers: [docker, container, compose]
adapters: []
---

# Docker (optional)

- Docker is optional: the project must also run without it unless containerisation is the requirement.
- Multi-stage builds, non-root user, pinned base images.
