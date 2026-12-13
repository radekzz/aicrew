import { join } from "node:path";
import { CommandAdapter, fileExists, findFiles, readJson, type AdapterContext, type ProjectCapabilities } from "@aicrew/project-sdk";

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
  workspaces?: unknown;
}

export function packageManager(ws: string, pkg: PackageJson | null): "pnpm" | "yarn" | "bun" | "npm" {
  const declared = pkg?.packageManager?.split("@")[0];
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;
  if (fileExists(ws, "pnpm-lock.yaml")) return "pnpm";
  if (fileExists(ws, "yarn.lock")) return "yarn";
  if (fileExists(ws, "bun.lockb") || fileExists(ws, "bun.lock")) return "bun";
  return "npm";
}

const run = (pm: string, script: string) => (pm === "npm" ? `npm run ${script}` : pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`);

export function deps(pkg: PackageJson | null): Record<string, string> {
  return { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
}

const WEB_FRAMEWORKS = ["react", "vue", "svelte", "@angular/core", "next", "nuxt", "vite", "solid-js", "astro", "preact", "@remix-run/react"];

/** Node.js projects (libraries, CLIs, APIs and web front-ends). */
export class NodeAdapter extends CommandAdapter {
  id = "nodejs";
  name = "Node.js";
  priority = 20;

  async detect(workspace: string): Promise<boolean> {
    return fileExists(workspace, "package.json");
  }

  protected baseCapabilities(workspace: string, ctx?: Partial<AdapterContext>): ProjectCapabilities {
    const pkg = readJson<PackageJson>(join(workspace, "package.json"));
    const pm = packageManager(workspace, pkg);
    const s = pkg?.scripts ?? {};
    const d = deps(pkg);
    const ts = fileExists(workspace, "tsconfig.json") || "typescript" in d;
    const ignore = ctx?.allowInstallScripts === false ? " --ignore-scripts" : "";
    const install =
      pm === "npm"
        ? fileExists(workspace, "package-lock.json")
          ? `npm ci --no-audit --no-fund${ignore}`
          : `npm install --no-audit --no-fund${ignore}`
        : pm === "pnpm"
          ? `pnpm install${ignore}`
          : pm === "yarn"
            ? `yarn install${ignore}`
            : `bun install${ignore}`;
    const testScript = s.test && !/no test specified/.test(s.test) ? s.test : null;
    const frameworks = WEB_FRAMEWORKS.filter((f) => f in d);
    const web = frameworks.length > 0;
    const previewScript = web ? (s.dev ? "dev" : s.preview ? "preview" : s.start ? "start" : null) : s.start ? "start" : s.dev ? "dev" : null;
    const hasTestFiles = findFiles(workspace, (r) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(r), 5, 5).length > 0;
    const notes: string[] = [];
    if (!testScript && hasTestFiles) notes.push("Test files exist but package.json has no test script.");
    return {
      adapter: this.id,
      languages: ts ? ["typescript", "javascript"] : ["javascript"],
      frameworks,
      packageManager: pm,
      commands: {
        install,
        build: s.build ? run(pm, "build") : null,
        test: testScript ? (pm === "npm" ? "npm test" : `${pm} test`) : null,
        lint: s.lint ? run(pm, "lint") : null,
        typecheck: s.typecheck ? run(pm, "typecheck") : ts && fileExists(workspace, "tsconfig.json") ? "npx --no-install tsc --noEmit -p ." : null,
        e2e: s["test:e2e"] ? run(pm, "test:e2e") : s.e2e ? run(pm, "e2e") : null,
        preview: previewScript ? run(pm, previewScript) : null,
        previewUrl: null,
      },
      requiredWorkerCapabilities: ["nodejs"],
      gui: web ? "web" : "none",
      hasTests: Boolean(testScript),
      notes,
      blockers: [],
    };
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    return this.baseCapabilities(workspace, ctx);
  }
}

export default () => new NodeAdapter();
