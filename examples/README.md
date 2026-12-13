# Examples

| Example | Use |
|---|---|
| `assignments/web-taskboard.md` | Scenario A: new responsive web app (auth, projects, Kanban, filtering, persistence) |
| `assignments/maintenance.md` + `legacy-inventory-api/` | Scenario B: analyse an existing repository, fix defects, improve performance, add regression tests |
| `assignments/unity-game.md` | Scenario C: small Unity game (needs Unity installed on a worker) |
| `assignments/python-cli.md` | Small Python CLI with tests (cheap smoke test of the pipeline) |
| `assignments/static-landing.md` | Cheapest possible end-to-end run (static site, visual checks) |

Create a project from an assignment file:

```bash
pnpm studio project create --name "Taskboard" --file examples/assignments/web-taskboard.md
pnpm studio project create --name "Inventory maintenance" --file examples/assignments/maintenance.md --path examples/legacy-inventory-api
```

`--path` imports a **copy** of the directory; the example itself stays unchanged.
