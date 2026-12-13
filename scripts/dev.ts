/**
 * Development mode: control plane + local worker (`studio start`, restarted
 * on backend source changes via `node --watch`) and the Vite dev server with
 * hot reload for the dashboard (proxying /api and /ws to the control plane).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureConfigFile, loadConfig, studioHome } from "@aicrew/shared";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envFile = join(root, ".env");
if (existsSync(envFile)) {
  const before = { ...process.env };
  process.loadEnvFile(envFile);
  Object.assign(process.env, before);
}
ensureConfigFile(studioHome());
const cfg = loadConfig({ repoRoot: root });
const studioUrl = `http://127.0.0.1:${cfg.port}`;
const children: ChildProcess[] = [];

function run(name: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `[${name}] `;
  const pipe = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) => {
    let buf = "";
    stream.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) out.write(prefix + l + "\n");
    });
  };
  pipe(child.stdout!, process.stdout);
  pipe(child.stderr!, process.stderr);
  child.on("exit", (code, signal) => {
    process.stdout.write(`${prefix}exited (${signal ?? code})\n`);
    if (!stopping) shutdown(code ?? 1);
  });
  children.push(child);
}

let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 3000).unref();
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

run("studio", process.execPath, [
  "--disable-warning=ExperimentalWarning",
  "--watch-path=apps",
  "--watch-path=packages",
  "--watch-path=providers",
  "--watch-path=adapters",
  "apps/cli/src/main.ts",
  "start",
]);
run("dashboard", "corepack", ["pnpm", "--filter", "@aicrew/dashboard", "dev"], { STUDIO_URL: studioUrl });

console.log(`Dev mode: dashboard with hot reload at http://127.0.0.1:5173/#token=${cfg.adminToken}\nControl plane at ${studioUrl}`);
