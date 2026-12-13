import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CommandAdapter, fileExists, findFiles, type AdapterContext, type CommandResult, type ProjectArtifact, type ProjectCapabilities } from "@aicrew/project-sdk";
import type { GateId } from "@aicrew/shared";

function readText(...parts: string[]): string {
  try {
    return readFileSync(join(...parts), "utf8");
  } catch {
    return "";
  }
}

function onPath(cmd: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) if (existsSync(join(dir, cmd + ext))) return true;
  }
  return false;
}

const normalize = (name: string) => name.toLowerCase().replace(/[_.]/g, "-");

/** Collects declared dependency names from requirements files, pyproject.toml and setup.py (best effort, no TOML parser). */
export function pythonDependencies(ws: string): Set<string> {
  const out = new Set<string>();
  const reqFiles = ["requirements.txt", "requirements-dev.txt", "requirements_dev.txt", "dev-requirements.txt", "requirements-test.txt"];
  for (const f of reqFiles) {
    for (const line of readText(ws, f).split(/\r?\n/)) {
      const m = line.trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
      if (m && !line.trim().startsWith("-")) out.add(normalize(m[1]));
    }
  }
  const text = readText(ws, "pyproject.toml") + "\n" + readText(ws, "setup.py") + "\n" + readText(ws, "setup.cfg");
  // Quoted requirement strings ("pytest>=8", 'flask[async]') in dependency arrays / install_requires.
  for (const m of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;][^"']*)?["']/g)) out.add(normalize(m[1]));
  // Poetry style tables: `pytest = "^8"` inside a [*dependencies*] section.
  let inDeps = false;
  for (const line of readText(ws, "pyproject.toml").split(/\r?\n/)) {
    const h = line.match(/^\s*\[([^\]]+)\]/);
    if (h) {
      inDeps = /dependencies/.test(h[1]);
      continue;
    }
    const m = inDeps ? line.match(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/) : null;
    if (m && m[1] !== "python") out.add(normalize(m[1]));
  }
  return out;
}

function findAppObject(ws: string, ctor: "Flask" | "FastAPI"): string | null {
  const candidates = ["app.py", "main.py", "wsgi.py", "asgi.py", "server.py", "app/main.py", "app/__init__.py", "src/main.py", "src/app.py", "api/main.py"];
  const re = new RegExp(`^(\\w+)\\s*(?::\\s*\\w+\\s*)?=\\s*${ctor}\\(`, "m");
  for (const c of candidates) {
    const m = readText(ws, c).match(re);
    if (m) {
      const mod = c.replace(/\/__init__\.py$/, "").replace(/\.py$/, "").replace(/^src\//, "").replace(/\//g, ".");
      return `${mod}:${m[1]}`;
    }
  }
  return null;
}

/** Python projects (pip/venv based; pytest, ruff, mypy; Flask/FastAPI/Django previews). */
export class PythonAdapter extends CommandAdapter {
  id = "python";
  name = "Python";
  priority = 20;

  async detect(workspace: string): Promise<boolean> {
    return fileExists(workspace, "pyproject.toml") || fileExists(workspace, "requirements.txt") || fileExists(workspace, "setup.py");
  }

  async discoverCapabilities(workspace: string, ctx?: Partial<AdapterContext>): Promise<ProjectCapabilities> {
    const win = process.platform === "win32";
    const bin = win ? ".venv\\Scripts\\" : ".venv/bin/";
    const py = `${bin}python`;
    const pip = `${bin}pip`;
    const sysPython = win ? "python" : "python3";
    const d = pythonDependencies(workspace);
    const pyproject = readText(workspace, "pyproject.toml");
    const setupPy = fileExists(workspace, "setup.py");
    const installable = setupPy || /^\[(project|build-system)\]/m.test(pyproject);
    const hasDevExtra = /^\[project\.optional-dependencies\][\s\S]*?^\s*dev\s*=/m.test(pyproject) || /extras_require[\s\S]{0,200}["']dev["']/.test(readText(workspace, "setup.py"));
    const notes: string[] = [];
    const blockers: string[] = [];

    const testFiles = findFiles(workspace, (r) => /(^|[\\/])(test_[^\\/]*|[^\\/]*_test)\.py$/.test(r), 5, 5);
    const hasTests = testFiles.length > 0 || d.has("pytest");

    const installParts: string[] = [`${sysPython} -m venv .venv`];
    const reqs = ["requirements.txt", "requirements-dev.txt", "requirements_dev.txt", "dev-requirements.txt", "requirements-test.txt"].filter((f) => fileExists(workspace, f));
    if (reqs.length) installParts.push(`${pip} install ${reqs.map((r) => `-r ${r}`).join(" ")}`);
    if (installable) installParts.push(`${pip} install -e ${hasDevExtra ? '".[dev]"' : "."}`);
    else if (pyproject && !reqs.length) notes.push("pyproject.toml has no [project]/[build-system] table; nothing to pip install.");
    if (hasTests && !d.has("pytest")) {
      installParts.push(`${pip} install pytest`);
      notes.push("Tests exist but pytest is not a declared dependency; it is installed into the venv for verification.");
    }
    if (fileExists(workspace, "uv.lock")) notes.push("uv.lock present; the adapter installs with pip into .venv (lock not enforced).");
    if (fileExists(workspace, "poetry.lock")) notes.push("poetry.lock present; the adapter installs with pip into .venv (lock not enforced).");
    if (ctx?.allowInstallScripts === false) notes.push("pip cannot fully disable build scripts (setup.py / build backends run during install).");

    const ruffConfigured = /^\[tool\.ruff/m.test(pyproject) || fileExists(workspace, "ruff.toml") || fileExists(workspace, ".ruff.toml");
    const lint = d.has("ruff") ? `${py} -m ruff check .` : ruffConfigured ? "ruff check ." : null;
    if (ruffConfigured && !d.has("ruff") && !onPath("ruff")) notes.push("ruff is configured but neither declared nor on PATH; lint will be blocked.");
    const typecheck = d.has("mypy") ? `${py} -m mypy .` : d.has("pyright") ? `${py} -m pyright` : null;

    const frameworks: string[] = [];
    let preview: string | null = null;
    let previewUrl: string | null = null;
    if (d.has("django") && fileExists(workspace, "manage.py")) {
      frameworks.push("django");
      preview = `${py} manage.py runserver 127.0.0.1:8000 --noreload`;
      previewUrl = "http://127.0.0.1:8000";
    } else if (d.has("fastapi")) {
      frameworks.push("fastapi");
      const obj = findAppObject(workspace, "FastAPI");
      if (obj) {
        preview = `${py} -m uvicorn ${obj} --host 127.0.0.1 --port 8000`;
        previewUrl = "http://127.0.0.1:8000";
        if (!d.has("uvicorn")) notes.push("FastAPI preview uses uvicorn, which is not a declared dependency.");
      } else notes.push("FastAPI detected but the app object could not be located; preview not configured.");
    } else if (d.has("flask")) {
      frameworks.push("flask");
      const obj = findAppObject(workspace, "Flask");
      if (obj) {
        preview = `${py} -m flask --app ${obj} run --host 127.0.0.1 --port 5000`;
        previewUrl = "http://127.0.0.1:5000";
      } else notes.push("Flask detected but the app object could not be located; preview not configured.");
    }
    if (d.has("django") && !frameworks.includes("django")) frameworks.push("django");

    if (!onPath(sysPython)) blockers.push(`${sysPython} is not available on PATH`);

    return {
      adapter: this.id,
      languages: ["python"],
      frameworks,
      packageManager: "pip",
      commands: {
        install: installParts.join(" && "),
        // Bytecode compilation as the build/compilation evidence (catches syntax errors).
        build: `${py} -m compileall -q -x "(\\.venv|node_modules|\\.git)" .`,
        test: hasTests ? `${py} -m pytest -q` : null,
        lint,
        typecheck,
        e2e: null,
        preview,
        previewUrl,
      },
      requiredWorkerCapabilities: ["python"],
      gui: preview ? "web" : "none",
      hasTests,
      notes,
      blockers,
    };
  }

  async installDependencies(ctx: AdapterContext): Promise<CommandResult> {
    const caps = await this.discoverCapabilities(ctx.workspace, ctx);
    if (caps.blockers.length && !ctx.overrides?.install) return { status: "blocked", summary: caps.blockers.join("; ") };
    return super.installDependencies(ctx);
  }

  async collectArtifacts(ctx: AdapterContext): Promise<ProjectArtifact[]> {
    const out = await super.collectArtifacts(ctx);
    for (const [d, kind] of [["htmlcov", "report"], ["reports", "report"]] as const) {
      const p = join(ctx.workspace, d);
      if (existsSync(p) && statSync(p).isDirectory()) out.push({ kind, name: d, workerPath: p, uploaded: false });
    }
    return out;
  }

  qualityGates(caps: ProjectCapabilities): GateId[] {
    const web = caps.gui === "web";
    return ["requirements", "compilation", "build", "lint", "unit_tests", "integration_tests", ...(web ? (["e2e_tests"] as GateId[]) : []), "code_review", "security", "documentation", "regression", ...(web ? (["visual"] as GateId[]) : []), "performance"];
  }
}

export default () => new PythonAdapter();
