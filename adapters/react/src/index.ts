import { join } from "node:path";
import { fileExists, readJson, type AdapterContext, type ProjectCapabilities } from "@aicrew/project-sdk";
import type { GateId } from "@aicrew/shared";
import { NodeAdapter, deps } from "@aicrew/adapter-nodejs";

/** React web applications (Vite, Next.js, CRA). Adds web-specific visual and e2e gates. */
export class ReactAdapter extends NodeAdapter {
  id = "react";
  name = "React (web)";
  priority = 30;

  async detect(workspace: string): Promise<boolean> {
    if (!fileExists(workspace, "package.json")) return false;
    const d = deps(readJson(join(workspace, "package.json")));
    return "react-dom" in d && !("react-native" in d) && !("expo" in d);
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const caps = this.baseCapabilities(workspace, ctx);
    const d = deps(readJson(join(workspace, "package.json")));
    caps.adapter = this.id;
    caps.gui = "web";
    caps.frameworks = [...new Set(["react", ...caps.frameworks, ...("next" in d ? ["next"] : []), ...("vite" in d ? ["vite"] : [])])];
    if ("vite" in d && caps.commands.preview && !/--host/.test(caps.commands.preview)) {
      // Bind explicitly to loopback so the preview is reachable for visual QA but not exposed.
      caps.commands.preview = `${caps.commands.preview}${caps.packageManager === "npm" ? " --" : ""} --host 127.0.0.1`;
    }
    if ("@playwright/test" in d && !caps.commands.e2e) caps.commands.e2e = "npx --no-install playwright test --reporter=line";
    return caps;
  }

  qualityGates(): GateId[] {
    return ["requirements", "compilation", "build", "lint", "unit_tests", "integration_tests", "e2e_tests", "code_review", "security", "documentation", "regression", "visual", "performance"];
  }
}

export default () => new ReactAdapter();
