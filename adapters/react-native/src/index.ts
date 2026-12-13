import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileExists, readJson, runStep, runTests, startPreview, type AdapterContext, type CommandResult, type PreviewResult, type ProjectCapabilities, type TestReport } from "@aicrew/project-sdk";
import type { GateId } from "@aicrew/shared";
import { NodeAdapter, deps } from "@aicrew/adapter-nodejs";

const MAESTRO_COMMAND = "maestro test .maestro";

function hasMaestroFlows(workspace: string): boolean {
  const p = join(workspace, ".maestro");
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * React Native / Expo projects. Native builds need Xcode / Android SDK and
 * simulators, so verification on a generic worker uses the web target (when
 * react-native-web is present) or falls back to a typecheck.
 */
export class ReactNativeAdapter extends NodeAdapter {
  id = "react-native";
  name = "React Native / Expo";
  priority = 40;

  async detect(workspace: string): Promise<boolean> {
    if (!fileExists(workspace, "package.json")) return false;
    const d = deps(readJson(join(workspace, "package.json")));
    return "react-native" in d || "expo" in d;
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const caps = this.baseCapabilities(workspace, ctx);
    const d = deps(readJson(join(workspace, "package.json")));
    const expo = "expo" in d;
    const web = "react-native-web" in d;
    caps.adapter = this.id;
    caps.gui = "mobile";
    caps.frameworks = [...new Set(["react-native", ...(expo ? ["expo"] : []), ...(web ? ["react-native-web"] : []), ...caps.frameworks.filter((f) => f !== "react")])];

    // Preview: only the Expo web target can be previewed headlessly.
    if (expo && web) {
      caps.commands.preview = "npx expo start --web";
      caps.commands.previewUrl = null;
    } else {
      caps.commands.preview = null;
      caps.commands.previewUrl = null;
      caps.notes.push(
        expo
          ? "Web preview not applicable: react-native-web is not a dependency (native preview needs a simulator/emulator)."
          : "Web preview not applicable for bare React Native (native preview needs a simulator/emulator).",
      );
    }

    // Build for verification: web export when possible, else typecheck only (native builds are out of scope here).
    if (expo && web) {
      caps.commands.build = "npx expo export --platform web";
    } else {
      caps.commands.build = null;
      caps.notes.push("Native builds are not run by this adapter; the build gate falls back to a typecheck.");
    }

    // Unit tests via jest.
    if (!caps.commands.test && ("jest" in d || "jest-expo" in d)) {
      caps.commands.test = "npx --no-install jest --ci";
      caps.hasTests = true;
    }

    // E2E via Maestro flows.
    if (!caps.commands.e2e && hasMaestroFlows(workspace)) {
      caps.commands.e2e = MAESTRO_COMMAND;
      caps.notes.push("Maestro flows found in .maestro/ (needs worker capability \"maestro\" plus a running simulator/emulator).");
    }

    caps.requiredWorkerCapabilities = ["nodejs"];
    caps.notes.push('Optional worker capabilities: "ios-simulator", "android-emulator" (native runs), "maestro" (e2e flows).');
    return caps;
  }

  async build(ctx: AdapterContext): Promise<CommandResult> {
    const c = await this.commands(ctx);
    if (c.build) return runStep(ctx, c.build, "build");
    if (c.typecheck) {
      const r = await runStep(ctx, c.typecheck, "build (typecheck only)");
      return { ...r, summary: `${r.summary}; native build not executed (typecheck used as build verification)` };
    }
    return { status: "not_executed", summary: "no web build target and no typecheck available; native builds require iOS/Android toolchains" };
  }

  async e2e(ctx: AdapterContext): Promise<TestReport> {
    const c = await this.commands(ctx);
    if (!c.e2e) {
      return { status: "not_executed", summary: "no e2e tests: no .maestro/ flows and no e2e script defined" };
    }
    if (c.e2e === MAESTRO_COMMAND && !ctx.workerCapabilities.includes("maestro")) {
      return { status: "not_executed", summary: 'Maestro flows exist but this worker lacks the "maestro" capability (and a simulator/emulator); e2e not executed' };
    }
    return runTests(ctx, c.e2e, "e2e tests");
  }

  async launchPreview(ctx: AdapterContext): Promise<PreviewResult> {
    const c = await this.commands(ctx);
    if (!c.preview) {
      return { status: "not_applicable", url: null, summary: "no web preview for this React Native project (requires react-native-web + Expo)", stop: async () => {}, logs: () => "" };
    }
    return startPreview(ctx, c.preview, c.previewUrl, 180_000);
  }

  qualityGates(): GateId[] {
    return ["requirements", "compilation", "build", "lint", "unit_tests", "integration_tests", "e2e_tests", "code_review", "security", "documentation", "regression", "visual", "performance"];
  }
}

export default () => new ReactNativeAdapter();
