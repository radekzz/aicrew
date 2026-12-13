# Workflow profiles

Each `*.md` file here is a workflow profile: YAML front matter with default project settings (`settings`, same shape as `ProjectSettings`, autonomy limits merged field by field) and a Markdown description that is copied into the project memory (`workflow.md`).

Select a profile when creating a project (`workflow: "prototype"` in the API, the wizard, or `studio project create --workflow prototype`). User settings always override profile defaults. Without a selection the `standard` profile is used. Add a new profile by adding a file; no code change or restart of workers is needed (the control plane loads profiles at start).
