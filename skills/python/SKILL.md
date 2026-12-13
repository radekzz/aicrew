---
name: python
description: Python
version: "1.0.0"
triggers: [python, django, flask, fastapi, pytest, pip]
adapters: [python]
---

# Python

- Use a `.venv`, `pyproject.toml` (or requirements.txt), type hints and `ruff` for linting.
- Tests with pytest; keep fixtures small; use tmp_path for files.
- FastAPI for APIs (pydantic validation); uvicorn for local preview.
