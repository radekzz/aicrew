import { CommandAdapter, type AdapterContext, type ProjectCapabilities } from "@aicrew/project-sdk";

/**
 * Generic command-based adapter: runs arbitrary user/architect defined
 * install, build, test, lint and preview commands. Used when no specialised
 * adapter detects the workspace.
 */
export class GenericAdapter extends CommandAdapter {
  id = "generic";
  name = "Generic (command based)";
  priority = 0;

  async detect(): Promise<boolean> {
    return true;
  }

  async discoverCapabilities(_workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const o = ctx?.overrides ?? {};
    const notes: string[] = [];
    if (!o.build && !o.test) notes.push("No build/test commands configured; gates will report not_executed until commands are defined.");
    return {
      adapter: this.id,
      languages: [],
      frameworks: [],
      commands: { ...o },
      requiredWorkerCapabilities: [],
      gui: o.preview ? "web" : "none",
      hasTests: Boolean(o.test),
      notes,
      blockers: [],
    };
  }
}

export default () => new GenericAdapter();
