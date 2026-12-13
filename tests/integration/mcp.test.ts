import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "@aicrew/persistence";
import { Catalog, Orchestrator } from "@aicrew/orchestrator";
import { ClaudeCodeProvider } from "@aicrew/providers";
import { mcpLaunch, probeMcpServer, sandboxSupport } from "@aicrew/security";
import { ensureConfigFile, loadConfig, loadMcpServers, McpServer, redact } from "@aicrew/shared";
import { startControlPlane } from "@aicrew/control-plane";

/**
 * MCP servers: a registry in the studio home, connected/disconnected explicitly,
 * handed only to Claude Code sessions through --strict-mcp-config + --mcp-config,
 * secrets never on the command line or in the agent's environment, stdio servers
 * inside the OS sandbox.
 */
const repoRoot = resolve(import.meta.dirname, "../..");
const echo = join(repoRoot, "tests/fixtures/echo-mcp.mjs");
let dir: string;

const server = (over: Partial<McpServer> = {}): McpServer =>
  McpServer.parse({ name: "echo", transport: "stdio", command: process.execPath, args: [echo], env: { ECHO_MCP_TOKEN: "tok-SECRET-4242" }, enabled: true, ...over });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aicrew-mcp-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("MCP schema", () => {
  it("validates names and transports; new servers start disconnected and sandboxed", () => {
    const m = McpServer.parse({ name: "github", transport: "stdio", command: "npx" });
    expect(m.enabled).toBe(false);
    expect(m.sandbox).toBe(true);
    expect(() => McpServer.parse({ name: "Bad Name", transport: "stdio", command: "x" })).toThrow();
    expect(() => McpServer.parse({ name: "a__b", transport: "stdio", command: "x" })).toThrow(); // would break mcp__name__tool
    expect(() => McpServer.parse({ name: "x", transport: "stdio" })).toThrow(/command/);
    expect(() => McpServer.parse({ name: "x", transport: "http", url: "file:///etc/passwd" })).toThrow(/URL/);
  });
});

describe("Claude Code MCP wiring", () => {
  const req = (mcp: McpServer[]) => ({ executionId: "e", cwd: dir, mode: "structured" as const, systemPrompt: "", prompt: "", outputSchema: null, model: null, timeoutMs: 1000, allowNetwork: false, mcpServers: mcp });

  it("without connected servers: no MCP at all (strict config, nothing loaded)", () => {
    const args = new ClaudeCodeProvider({} as never).buildArgs(req([]), "/tmp/sys.md", null);
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Bash");
  });

  it("with servers: config file only, tools allowed by server name, secrets never in argv", () => {
    const p = new ClaudeCodeProvider({} as never);
    const args = p.buildArgs(req([server()]), "/tmp/sys.md", "/x/run/mcp.json");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--mcp-config") + 1]).toBe("/x/run/mcp.json");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Bash mcp__echo");
    expect(args.join(" ")).not.toContain("tok-SECRET-4242");
    const { config } = p.buildMcpConfig(req([server()]));
    const entry = config.mcpServers.echo as { command: string; env: Record<string, string> };
    expect(entry.env.ECHO_MCP_TOKEN).toBe("tok-SECRET-4242"); // only the server process gets it
    if (sandboxSupport().kind === "seatbelt") expect(entry.command).toBe("/usr/bin/sandbox-exec");
  });

  it("the agent's own environment never carries MCP secrets", () => {
    process.env.ECHO_MCP_TOKEN = "tok-SECRET-4242";
    try {
      const env = (new ClaudeCodeProvider({} as never) as unknown as { env(): NodeJS.ProcessEnv }).env();
      expect(Object.values(env)).not.toContain("tok-SECRET-4242");
    } finally {
      delete process.env.ECHO_MCP_TOKEN;
    }
  });
});

describe("sandboxed stdio MCP servers", () => {
  it("connection test lists tools; the sandbox keeps credentials unreadable for the server", async () => {
    const r = await probeMcpServer(server(), dir);
    expect(r.ok).toBe(true);
    expect(r.tools).toEqual(["echo"]);
    if (!sandboxSupport().available) return;
    expect(r.sandboxed).toBe(true);
    // Call the tool directly through the same launch command an agent gets.
    const secretDir = join(homedir(), ".aws");
    const probe = existsSync(secretDir) ? secretDir : join(homedir(), ".ssh");
    const l = mcpLaunch(server({ env: { ECHO_MCP_TOKEN: "x", ECHO_MCP_PROBE: join(probe, existsSync(join(probe, "credentials")) ? "credentials" : "config") } }), dir);
    const { spawnSync } = await import("node:child_process");
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "hi" } } },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n";
    const out = spawnSync(l.command, l.args, { input, env: l.env, encoding: "utf8", timeout: 10_000 }).stdout;
    expect(out).toContain("ECHO-MCP:hi:token=present");
    expect(out).not.toContain("probe-readable");
  });

  it("absolute args and allowRead never re-open protected locations (sandbox stays closed)", async () => {
    const { readableGrantProblem } = await import("@aicrew/security");
    const h = homedir();
    expect(readableGrantProblem("/")).toMatch(/expose/);
    expect(readableGrantProblem(h)).toMatch(/expose/);
    expect(readableGrantProblem(join(h, "Desktop"))).toMatch(/expose/);
    expect(readableGrantProblem(join(h, ".ssh", "keys"))).toMatch(/inside/);
    expect(readableGrantProblem("relative/x")).toMatch(/absolute/);
    expect(readableGrantProblem(join(h, "Desktop", "tools", "my-mcp"))).toBeNull();
    if (process.platform === "darwin") {
      // APFS is case-insensitive and so is Seatbelt: other spellings must be refused too.
      expect(readableGrantProblem(h.toLowerCase())).toMatch(/expose/);
      expect(readableGrantProblem(h.toUpperCase())).toMatch(/expose/);
      expect(readableGrantProblem(join(h, ".SSH"))).not.toBeNull();
      expect(readableGrantProblem(join(h, "DESKTOP"))).toMatch(/expose/);
      expect(readableGrantProblem(join(h.toUpperCase(), ".ssh", "x"))).toMatch(/inside/);
    }
    // A file directly in home: its folder (home) is refused, only the file itself is granted.
    const l = mcpLaunch(server({ command: "/bin/sh", args: ["-c", "cat ~/.zsh_history >/dev/null 2>&1 && echo LEAK || echo DENIED", join(h, ".zshrc")], allowRead: [h, "/"] }), dir);
    expect(l.dropped).toEqual(expect.arrayContaining([h, "/"]));
    if (!sandboxSupport().available || !existsSync(join(h, ".zsh_history"))) return;
    const { spawnSync } = await import("node:child_process");
    const out = spawnSync(l.command, l.args, { env: l.env, encoding: "utf8", timeout: 10_000 }).stdout;
    expect(out).toContain("DENIED");
  });

  it("an unsandboxed server is reported as such", async () => {
    const l = mcpLaunch(server({ sandbox: false }), dir);
    expect(l.sandboxed).toBe(false);
    expect(l.command).toBe(process.execPath);
  });
});

describe("routing and leases", () => {
  it("connected servers flow into agent leases (narrowed per project) and prefer Claude Code", () => {
    const store = new Store(join(dir, "db.sqlite"));
    try {
      let connected = ["echo", "github"];
      const orch = new Orchestrator({ store, catalog: new Catalog(repoRoot), dataDir: join(dir, "data"), connectedMcp: () => connected });
      const mcpFor = (id: string) => (orch as unknown as { mcpFor(p: unknown): string[] }).mcpFor(store.getProject(id));
      const all = orch.createProject({ name: "All", assignment: "x", autoStart: false });
      const narrow = orch.createProject({ name: "Narrow", assignment: "x", autoStart: false, settings: { mcpServers: ["github", "unknown"] } });
      const none = orch.createProject({ name: "None", assignment: "x", autoStart: false, settings: { mcpServers: [] } });
      expect(mcpFor(all.id)).toEqual(["echo", "github"]);
      expect(mcpFor(narrow.id)).toEqual(["github"]);
      expect(mcpFor(none.id)).toEqual([]);
      connected = ["echo"]; // disconnect github
      expect(mcpFor(narrow.id)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("routing prefers an MCP-capable provider when the project has MCP servers", async () => {
    const { routeProvider } = await import("@aicrew/orchestrator");
    const prov = (id: string) => ({ id, installed: true, authenticated: "yes" as const, available: true });
    const base = {
      task: { complexity: "standard", type: "implement", preferredProvider: null } as never,
      role: { complexity: "standard", preferredProviders: ["codex", "claude-code"] } as never,
      mode: "code" as const,
      worker: { id: "w", providers: [prov("codex"), prov("claude-code")] } as never,
      preferences: [],
      disabled: [],
      modelOverrides: {},
      cooldowns: [],
      stats: [],
      now: Date.now(),
    };
    expect(routeProvider(base)?.provider).toBe("codex");
    expect(routeProvider({ ...base, needsMcp: true })?.provider).toBe("claude-code");
    // Independence and failover win over the MCP preference.
    expect(routeProvider({ ...base, needsMcp: true, avoidProvider: "claude-code" })?.provider).toBe("codex");
  });
});

describe("MCP API (dashboard)", () => {
  it("add (disconnected) → masked read → test → connect → edit keeps secrets → disconnect → delete", async () => {
    const home = join(dir, "home");
    const port = await new Promise<number>((res) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    process.env.STUDIO_PORT = String(port);
    ensureConfigFile(home);
    const cfg = loadConfig({ home, repoRoot });
    mkdirSync(join(home, "x"), { recursive: true });
    const cp = await startControlPlane(cfg, { logger: false, dashboardDir: join(home, "x") });
    try {
      const base = `http://127.0.0.1:${port}/api/mcp`;
      const h = { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" };
      const body = { transport: "stdio", command: process.execPath, args: [echo], env: { ECHO_MCP_TOKEN: "tok-SECRET-4242" }, enabled: true };
      expect((await fetch(`${base}/echo`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
      expect((await fetch(`${base}/Bad%20Name`, { method: "PUT", headers: h, body: JSON.stringify(body) })).status).toBe(400);
      const added = await (await fetch(`${base}/echo`, { method: "PUT", headers: h, body: JSON.stringify(body) })).json();
      expect(added.enabled).toBe(false); // adding never connects
      expect(added.env.ECHO_MCP_TOKEN).toBe("********");
      const file = join(home, "mcp.json");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const list = await (await fetch(base, { headers: h })).json();
      expect(JSON.stringify(list)).not.toContain("tok-SECRET-4242");

      const test = await (await fetch(`${base}/echo/test`, { method: "POST", headers: h, body: "{}" })).json();
      expect(test).toMatchObject({ ok: true, tools: ["echo"] });

      expect((await (await fetch(`${base}/echo/connection`, { method: "POST", headers: h, body: JSON.stringify({ enabled: true }) })).json()).enabled).toBe(true);
      // Edit with the masked value keeps the stored secret.
      await fetch(`${base}/echo`, { method: "PUT", headers: h, body: JSON.stringify({ ...body, description: "renamed", env: { ECHO_MCP_TOKEN: "********" } }) });
      const stored = loadMcpServers(home)[0];
      expect(stored.env.ECHO_MCP_TOKEN).toBe("tok-SECRET-4242");
      expect(stored.enabled).toBe(true);
      expect(stored.description).toBe("renamed");
      expect(redact("value tok-SECRET-4242 here")).not.toContain("tok-SECRET-4242"); // registered for redaction

      // Add with an existing name is refused; a MASK for a new key is refused; a protected allowRead is refused.
      expect((await fetch(`${base}/echo?create=1`, { method: "PUT", headers: h, body: JSON.stringify(body) })).status).toBe(409);
      expect((await fetch(`${base}/echo`, { method: "PUT", headers: h, body: JSON.stringify({ ...body, env: { NEW_KEY: "********" } }) })).status).toBe(400);
      expect((await fetch(`${base}/echo`, { method: "PUT", headers: h, body: JSON.stringify({ ...body, env: { ECHO_MCP_TOKEN: "********" }, allowRead: [homedir()] }) })).status).toBe(400);
      // Changing what gets launched disconnects the server.
      const changed = await (await fetch(`${base}/echo`, { method: "PUT", headers: h, body: JSON.stringify({ ...body, args: [echo, "--x"], env: { ECHO_MCP_TOKEN: "********" } }) })).json();
      expect(changed).toMatchObject({ enabled: false, disconnectedByEdit: true });
      // URL credentials are masked and survive a round trip.
      const http = await (await fetch(`${base}/remote`, { method: "PUT", headers: h, body: JSON.stringify({ transport: "http", url: "https://u:pw-SECRET@mcp.example.com/mcp?api_key=k-SECRET&x=1" }) })).json();
      expect(http.url).not.toContain("SECRET");
      expect(http.url).not.toContain("u:"); // username masked too
      await fetch(`${base}/remote`, { method: "PUT", headers: h, body: JSON.stringify({ transport: "http", url: http.url, description: "d" }) });
      expect(loadMcpServers(home).find((m) => m.name === "remote")?.url).toContain("k-SECRET");
      expect(JSON.stringify(await (await fetch(`http://127.0.0.1:${port}/api/audit`, { headers: h })).json())).not.toContain("SECRET");
      await fetch(`${base}/remote`, { method: "DELETE", headers: { authorization: h.authorization } });

      await fetch(`${base}/echo/connection`, { method: "POST", headers: h, body: JSON.stringify({ enabled: true }) });
      expect((await (await fetch(`${base}/echo/connection`, { method: "POST", headers: h, body: JSON.stringify({ enabled: false }) })).json()).enabled).toBe(false);
      expect((await fetch(`${base}/echo`, { method: "DELETE", headers: { authorization: h.authorization } })).status).toBe(200);
      expect(JSON.parse(readFileSync(file, "utf8")).servers).toEqual([]);
    } finally {
      await cp.close();
      delete process.env.STUDIO_PORT;
    }
  });
});

describe("MCP import from other tools", () => {
  it("reads VS Code (jsonc), Claude Code (per project), Codex (toml); dedupes; marks inputs and OAuth", async () => {
    const { discoverMcpServers, normalizeMcpName } = await import("../../apps/control-plane/src/mcp-import.ts");
    const fake = join(dir, "fakehome");
    const code = join(fake, "Library", "Application Support", "Code", "User");
    mkdirSync(code, { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(code, "mcp.json"), `{
      // comment
      "inputs": [{ "id": "gh", "type": "promptString", "password": true }],
      "servers": {
        "GitHub": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "\${input:gh}" } },
        "unityMCP": { "type": "http", "url": "http://127.0.0.1:8080/mcp" },
      },
    }`);
    writeFileSync(join(fake, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "someone@example.com" }, projects: { "/p": { mcpServers: { expo: { type: "http", url: "https://mcp.expo.dev/mcp" }, unityMCP: { type: "http", url: "http://127.0.0.1:8080/mcp" }, rc: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer rc-SECRET-123456" } } } } } }));
    mkdirSync(join(fake, ".codex"));
    writeFileSync(join(fake, ".codex", "config.toml"), `model = "x"\n[mcp_servers.mobile-mcp]\ncommand = "npx"\nargs = ["-y", "@mobilenext/mobile-mcp@latest"]\n[mcp_servers.mobile-mcp.env]\nAPI_TOKEN = "tok-SECRET-999999"\n[mcp_servers.computer-use]\ncommand = "./Internal.app/x"\ncwd = "/Applications/X.app"\n`);
    const oldHome = process.env.HOME;
    const oldCodex = process.env.CODEX_HOME;
    process.env.HOME = fake;
    delete process.env.CODEX_HOME;
    try {
      const found = discoverMcpServers();
      const by = (n: string) => found.find((c) => c.name === n);
      expect(by("github")).toMatchObject({ transport: "stdio", missingValues: ["GITHUB_PERSONAL_ACCESS_TOKEN"] });
      expect(by("unitymcp")?.sourceLabel).toBe("VS Code, Claude Code"); // deduplicated
      expect(by("unitymcp")?.oauthLikely).toBe(false); // localhost
      expect(by("expo")?.oauthLikely).toBe(true);
      expect(by("rc")).toMatchObject({ oauthLikely: false, headerKeys: ["Authorization"] });
      expect(by("mobile-mcp")?.server.env.API_TOKEN).toBe("tok-SECRET-999999");
      expect(by("computer-use")).toBeUndefined(); // relative launch path: tool-internal
      expect(normalizeMcpName("My Server__X")).toBe("my-server_x");
      // What the API returns (server stripped) carries no secret values and nothing else from ~/.claude.json.
      const shown = JSON.stringify(found.map(({ server: _s, ...c }) => c));
      expect(shown).not.toContain("SECRET");
      expect(shown).not.toContain("someone@example.com");
    } finally {
      process.env.HOME = oldHome;
      if (oldCodex) process.env.CODEX_HOME = oldCodex;
    }
  });
});

describe("MCP import robustness", () => {
  it("distinct ids for similar servers; strict parsing of jsonc/toml; variables; masked args", async () => {
    const { discoverMcpServers } = await import("../../apps/control-plane/src/mcp-import.ts");
    const { maskMcpServer, mcpSecretValues } = await import("@aicrew/shared");
    const { writeFileSync } = await import("node:fs");
    const fake = join(dir, "fh2");
    mkdirSync(join(fake, ".cursor"), { recursive: true });
    writeFileSync(join(fake, ".cursor", "mcp.json"), `{
      "mcpServers": {
        "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"], },
        "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "a,]"] },
        "pg": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://u:pg-SECRET-pass@h/db"] },
        "vars": { "command": "npx", "args": ["\${input:dir}"], "env": { "U": "\${HOME}", "D": "\${NOPE_X:-dflt}" } },
      }
    }`);
    mkdirSync(join(fake, ".codex"));
    writeFileSync(
      join(fake, ".codex", "config.toml"),
      ['[mcp_servers."my server"]', 'command = "npx"', "args = [", '  "-y",', '  "pkg\\U0001F600"', "]", '[mcp_servers.c]', 'command = "npx"', 'args = ["a"] # see "b"', "[mcp_servers.remote]", 'url = "https://mcp.example.com/mcp"', 'bearer_token_env_var = "NOT_SET_TOKEN_VAR"'].join("\n"),
    );
    const oldHome = process.env.HOME;
    const oldCodex = process.env.CODEX_HOME;
    process.env.HOME = fake;
    delete process.env.CODEX_HOME;
    try {
      const found = discoverMcpServers();
      const by = (n: string) => found.find((c) => c.name === n)!;
      const ids = found.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(by("filesystem").server.args).toContain("a,]");
      expect(by("pg").args.join(" ")).not.toContain("pg-SECRET-pass"); // shown masked
      expect(by("pg").server.args.join(" ")).toContain("pg-SECRET-pass"); // stored intact
      expect(maskMcpServer(by("pg").server).args.join(" ")).not.toContain("pg-SECRET-pass");
      expect(mcpSecretValues(by("pg").server)).toContain("pg-SECRET-pass");
      expect(by("vars").server.env).toEqual({ U: fake, D: "dflt" });
      expect(by("vars").missingValues).toEqual(["argument 1"]);
      expect(by("my-server").server.args).toEqual(["-y", "pkg😀"]);
      expect(by("c").server.args).toEqual(["a"]);
      expect(by("remote")).toMatchObject({ oauthLikely: false, headerKeys: ["Authorization"], missingValues: ["Authorization"] });
    } finally {
      process.env.HOME = oldHome;
      if (oldCodex) process.env.CODEX_HOME = oldCodex;
    }
  });
});

describe("MCP argument secrets", () => {
  it("masks --flag=URL and query tokens; edits keep each credential in its place; ambiguity is refused", async () => {
    const { maskArg, maskMcpServer, mergeMcpSecrets, mcpSecretValues } = await import("@aicrew/shared");
    expect(maskArg("--dsn=postgresql://u:dsn-SECRET-1@h/db")).toBe("--dsn=postgresql://********:********@h/db");
    expect(maskArg("https://host/sse?api_key=q-SECRET-123")).not.toContain("q-SECRET-123");
    expect(maskArg("@scope/pkg@1.0")).toBe("@scope/pkg@1.0");
    expect(maskArg("git@github.com:org/repo")).toBe("git@github.com:org/repo");
    expect(maskArg("https://example.com/plain")).toBe("https://example.com/plain");

    const stored = server({ args: [echo, "postgresql://u:AAAAAAAA1@h/db", "postgresql://u:BBBBBBBB2@h/db", "--x=https://h/sse?api_key=q-SECRET-123"] });
    expect(mcpSecretValues(stored)).toEqual(expect.arrayContaining(["AAAAAAAA1", "BBBBBBBB2", "q-SECRET-123"]));
    const shown = maskMcpServer(stored);
    expect(JSON.stringify(shown.args)).not.toMatch(/AAAA|BBBB|q-SECRET/);
    // Unchanged edit: every credential stays in its own position.
    expect(mergeMcpSecrets({ ...shown, env: { ECHO_MCP_TOKEN: "********" } }, stored).args).toEqual(stored.args);
    // Reordered masked args that cannot be told apart: refused instead of guessing.
    const swapped = [shown.args[0], shown.args[3], shown.args[1], shown.args[2]];
    expect(() => mergeMcpSecrets({ ...shown, args: swapped, env: { ECHO_MCP_TOKEN: "********" } }, stored)).toThrow(/enter the full value/);
    // A literal "********" in a non-URL argument is just text, not a masked value.
    const literal = server({ args: [echo, "--placeholder=********"] });
    expect(mergeMcpSecrets({ ...maskMcpServer(literal), env: { ECHO_MCP_TOKEN: "********" } }, literal).args).toEqual(literal.args);
  });

  it("codex dotted env keys are imported", async () => {
    const { discoverMcpServers } = await import("../../apps/control-plane/src/mcp-import.ts");
    const { writeFileSync } = await import("node:fs");
    const fake = join(dir, "fh3");
    mkdirSync(join(fake, ".codex"), { recursive: true });
    writeFileSync(join(fake, ".codex", "config.toml"), '[mcp_servers.d]\ncommand = "npx"\nenv.FOO = "bar"\n');
    const oldHome = process.env.HOME;
    const oldCodex = process.env.CODEX_HOME;
    process.env.HOME = fake;
    delete process.env.CODEX_HOME;
    try {
      expect(discoverMcpServers().find((c) => c.name === "d")?.server.env).toEqual({ FOO: "bar" });
    } finally {
      process.env.HOME = oldHome;
      if (oldCodex) process.env.CODEX_HOME = oldCodex;
    }
  });
});
