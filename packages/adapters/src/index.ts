import { AdapterRegistry, type ProjectAdapter } from "@aicrew/project-sdk";
import { GenericAdapter } from "@aicrew/adapter-generic";
import { NodeAdapter } from "@aicrew/adapter-nodejs";
import { ReactAdapter } from "@aicrew/adapter-react";
import { ReactNativeAdapter } from "@aicrew/adapter-react-native";
import { PythonAdapter } from "@aicrew/adapter-python";
import { DotnetAdapter } from "@aicrew/adapter-dotnet";
import { UnityAdapter } from "@aicrew/adapter-unity";
export { classifyUnityEnvironment, findUnityProjects, hasOtherEcosystemMarker, isSharedCompilerServerFailure, isUnityEditorCrash, isTestRunCrashEnvironment, shellQuote, UNITY_TIMEOUTS, unityProjectRoot, unityProjectVersion, unityRunsQueued, unityTimeout, withUnityRun } from "@aicrew/adapter-unity";
import { UnrealAdapter } from "@aicrew/adapter-unreal";
import { BlenderAdapter } from "@aicrew/adapter-blender";

/**
 * Creates the adapter registry with all built-in adapters plus plugin
 * modules (absolute paths or package names whose default export is a factory
 * returning a ProjectAdapter). New adapters never require orchestrator changes.
 */
export async function createAdapterRegistry(plugins: string[] = []): Promise<AdapterRegistry> {
  const reg = new AdapterRegistry();
  const builtins: ProjectAdapter[] = [
    new GenericAdapter(),
    new NodeAdapter(),
    new ReactAdapter(),
    new ReactNativeAdapter(),
    new PythonAdapter(),
    new DotnetAdapter(),
    new UnityAdapter(),
    new UnrealAdapter(),
    new BlenderAdapter(),
  ];
  for (const a of builtins) reg.register(a);
  for (const mod of plugins) {
    try {
      const m = (await import(mod)) as { default?: unknown; adapter?: unknown };
      const factory = (m.adapter ?? m.default) as (() => ProjectAdapter) | undefined;
      if (typeof factory === "function") {
        const a = factory();
        if (a && typeof a.detect === "function" && typeof a.build === "function") reg.register(a);
      }
    } catch {
      /* not an adapter plugin */
    }
  }
  return reg;
}
