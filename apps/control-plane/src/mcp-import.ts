import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { maskArg, McpServer } from "@aicrew/shared";

/**
 * Discovers MCP servers the user already configured in other tools (VS Code,
 * Cursor, Claude Code, Claude Desktop, Codex) so they can be imported into the
 * studio registry. Only the MCP sections of those files are read; the dashboard
 * sees names, commands/hosts and key names, never secret values.
 */
export interface McpCandidate {
  id: string;
  source: string;
  sourceLabel: string;
  originalName: string;
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args: string[];
  /** URL without query/credentials. */
  urlDisplay?: string;
  envKeys: string[];
  headerKeys: string[];
  /** Values that cannot be imported (VS Code ${input:...}) - must be filled in after import. */
  missingValues: string[];
  /** Remote server without credentials: probably OAuth (one-time sign-in in Claude Code). */
  oauthLikely: boolean;
}

interface Raw {
  type?: string;
  transport?: string;
  command?: string;
  args?: unknown[];
  env?: Record<string, unknown>;
  url?: string;
  headers?: Record<string, unknown>;
}

interface Source {
  id: string;
  label: string;
  path: string;
  read: (text: string) => Array<[string, Raw]>;
}

const ID_KEY = randomBytes(32);

const entries = (o: unknown): Array<[string, Raw]> => (o && typeof o === "object" ? (Object.entries(o) as Array<[string, Raw]>) : []);

/** JSON with comments and trailing commas (VS Code files); strings are never touched. */
function parseJsonc(text: string): any {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else if (c === ",") {
      // Trailing comma: next significant character (skipping whitespace and comments) closes the container.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === "/" && text[j + 1] === "/") while (j < text.length && text[j] !== "\n") j++;
        else if (text[j] === "/" && text[j + 1] === "*") j = text.indexOf("*/", j + 2) + 2 || text.length;
        else break;
      }
      if (text[j] !== "}" && text[j] !== "]") out += c;
    } else out += c;
  }
  return JSON.parse(out);
}

/** TOML basic string body → value (\uXXXX, \UXXXXXXXX and the usual escapes). */
function tomlBasic(body: string): string {
  return body.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_m, e: string) => {
    if (e[0] === "u" || e[0] === "U") return String.fromCodePoint(parseInt(e.slice(1), 16));
    return ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\" } as Record<string, string>)[e] ?? e;
  });
}

/** Removes a `#` comment that is outside strings. */
function stripTomlComment(line: string): string {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") q = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

const TOML_STRING = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
const tomlStr = (m: RegExpMatchArray) => (m[1] !== undefined ? tomlBasic(m[1]) : m[2]);

/**
 * Minimal TOML reader for Codex `[mcp_servers.<name>]` tables: strings, (multi-line)
 * arrays of strings, inline tables of strings, `.env` / `.http_headers` sub-tables,
 * quoted table names. `bearer_token_env_var` becomes an Authorization header.
 */
function codexServers(text: string): Array<[string, Raw]> {
  const servers = new Map<string, Raw & Record<string, unknown>>();
  let current: { name: string; sub: string | null } | null = null;
  const lines = text.split("\n").map(stripTomlComment);
  const value = (v: string): unknown => {
    v = v.trim();
    if (v.startsWith("[")) return [...v.matchAll(TOML_STRING)].map(tomlStr);
    if (v.startsWith("{")) return Object.fromEntries([...v.matchAll(/([\w-]+|"[^"]+")\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)].map((m) => [m[1].replace(/^"|"$/g, ""), tomlStr([...m[2].matchAll(TOML_STRING)][0])]));
    const m = [...v.matchAll(TOML_STRING)][0];
    if (m && m.index === 0) return tomlStr(m);
    return v;
  };
  for (let li = 0; li < lines.length; li++) {
    const t = lines[li].trim();
    const head = /^\[mcp_servers\.(?:"([^"]+)"|([\w-]+))(?:\.(env|http_headers|env_http_headers))?\]$/.exec(t);
    if (head) {
      current = { name: head[1] ?? head[2], sub: head[3] ?? null };
      if (!servers.has(current.name)) servers.set(current.name, {});
      continue;
    }
    if (t.startsWith("[")) {
      current = null;
      continue;
    }
    if (!current || !t.includes("=")) continue;
    const i = t.indexOf("=");
    const key = t.slice(0, i).trim().replace(/^"|"$/g, "");
    let rhs = t.slice(i + 1).trim();
    // Multi-line arrays / inline tables: read until the bracket closes.
    const open = rhs.startsWith("[") ? "[" : rhs.startsWith("{") ? "{" : null;
    if (open) {
      const close = open === "[" ? "]" : "}";
      while (!rhs.replace(TOML_STRING, "").includes(close) && li + 1 < lines.length) rhs += " " + lines[++li].trim();
    }
    let v: unknown;
    try {
      v = value(rhs);
    } catch {
      continue;
    }
    const s = servers.get(current.name)!;
    if (current.sub === "env") (s.env ??= {})[key] = v;
    else if (current.sub === "http_headers") (s.headers ??= {})[key] = v;
    else if (current.sub === "env_http_headers") (s.headers ??= {})[key] = typeof v === "string" ? `\${env:${v}}` : v;
    else if (key === "env" && v && typeof v === "object" && !Array.isArray(v)) s.env = { ...(s.env ?? {}), ...(v as Record<string, unknown>) };
    else if (key === "http_headers" && v && typeof v === "object" && !Array.isArray(v)) s.headers = { ...(s.headers ?? {}), ...(v as Record<string, unknown>) };
    else if (key === "env_http_headers" && v && typeof v === "object") for (const [h, e] of Object.entries(v as Record<string, string>)) (s.headers ??= {})[h] = `\${env:${e}}`;
    else if (/^(env|http_headers)\./.test(key)) {
      const [table, ...rest] = key.split(".");
      const sub = rest.join(".").replace(/^"|"$/g, "");
      if (table === "env") (s.env ??= {})[sub] = v;
      else (s.headers ??= {})[sub] = v;
    } else if (key === "bearer_token_env_var" && typeof v === "string") (s.headers ??= {}).Authorization = `Bearer \${env:${v}}`;
    else s[key] = v;
  }
  return [...servers.entries()];
}

function sources(): Source[] {
  const h = homedir();
  const app = join(h, "Library", "Application Support");
  const vscode = (label: string, dir: string): Source[] => [
    { id: `${label}-mcp`, label, path: join(dir, "User", "mcp.json"), read: (t) => entries(parseJsonc(t).servers) },
    { id: `${label}-settings`, label: `${label} settings`, path: join(dir, "User", "settings.json"), read: (t) => entries(parseJsonc(t).mcp?.servers) },
  ];
  return [
    ...vscode("VS Code", join(app, "Code")),
    ...vscode("VS Code Insiders", join(app, "Code - Insiders")),
    ...vscode("VS Code", join(h, ".config", "Code")),
    { id: "cursor", label: "Cursor", path: join(h, ".cursor", "mcp.json"), read: (t) => entries(parseJsonc(t).mcpServers) },
    { id: "claude-desktop", label: "Claude Desktop", path: join(app, "Claude", "claude_desktop_config.json"), read: (t) => entries(JSON.parse(t).mcpServers) },
    {
      id: "claude-code",
      label: "Claude Code",
      path: join(h, ".claude.json"),
      // Only the mcpServers sections (user scope and per project); nothing else of this file is used.
      read: (t) => {
        const d = JSON.parse(t) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
        return [...entries(d.mcpServers), ...Object.values(d.projects ?? {}).flatMap((p) => entries(p.mcpServers))];
      },
    },
    { id: "codex", label: "Codex", path: join(process.env.CODEX_HOME ?? join(h, ".codex"), "config.toml"), read: codexServers },
  ];
}

const strMap = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => typeof v === "string") as Array<[string, string]>);

export function normalizeMcpName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/_{2,}/g, "_")
      .replace(/^[^a-z0-9]+|-+$/g, "")
      .slice(0, 40) || "server"
  );
}

/**
 * Resolves variables against the studio's environment: VS Code `${env:X}`, Claude Code
 * `${X}` and `${X:-default}`. Others (`${input:…}`, `${workspaceFolder}`) cannot be
 * resolved: they are blanked and reported as values to fill in.
 */
function resolveVars(v: string, missing: () => void): string {
  return v.replace(/\$\{([^}]+)\}/g, (_m, expr: string) => {
    const env = /^env:(\w+)$/.exec(expr);
    const plain = /^(\w+)(?::-(.*))?$/.exec(expr);
    const name = env?.[1] ?? plain?.[1];
    if (name && process.env[name]) return process.env[name]!;
    if (plain && plain[2] !== undefined) return plain[2];
    missing();
    return "";
  });
}

function convert(originalName: string, raw: Raw): { server: McpServer; missing: string[] } | null {
  const missing: string[] = [];
  const t = (raw.type ?? raw.transport ?? (raw.url ? "http" : "stdio")).toLowerCase();
  const transport = t === "sse" ? "sse" : t === "stdio" || (!raw.url && raw.command) ? "stdio" : "http";
  const mark = (what: string) => () => missing.push(what);
  const env = Object.fromEntries(Object.entries(strMap(raw.env)).map(([k, v]) => [k, resolveVars(v, mark(k))]));
  const headers = Object.fromEntries(Object.entries(strMap(raw.headers)).map(([k, v]) => [k, resolveVars(v, mark(k))]));
  const args = (raw.args ?? []).filter((a): a is string => typeof a === "string").map((a, i) => resolveVars(a, mark(`argument ${i + 1}`)));
  const command = typeof raw.command === "string" ? resolveVars(raw.command, mark("command")) : undefined;
  const url = typeof raw.url === "string" ? resolveVars(raw.url, mark("url")) : undefined;
  const parsed = McpServer.safeParse({
    name: normalizeMcpName(originalName),
    transport,
    ...(transport === "stdio" ? { command, args, env } : { url, headers }),
    enabled: false,
  });
  return parsed.success ? { server: parsed.data, missing: [...new Set(missing)] } : null;
}

function displayUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return undefined;
  }
}

/** All importable servers; identical definitions from several tools are listed once (sources joined). */
export function discoverMcpServers(): Array<McpCandidate & { server: McpServer }> {
  const out = new Map<string, McpCandidate & { server: McpServer }>();
  for (const src of sources()) {
    if (!existsSync(src.path)) continue;
    let list: Array<[string, Raw]> = [];
    try {
      list = src.read(readFileSync(src.path, "utf8"));
    } catch {
      continue; // unreadable or invalid file: skip silently
    }
    for (const [originalName, raw] of list) {
      if (!raw || typeof raw !== "object") continue;
      const c = convert(originalName, raw);
      if (!c) continue;
      // Relative launch paths only work inside the tool that defined them (e.g. Codex app internals).
      if (c.server.transport === "stdio" && c.server.command!.includes("/") && !c.server.command!.startsWith("/")) continue;
      const s = c.server;
      // Same launch AND same values (two accounts of one server stay separate); the key itself is never exposed.
      const key = JSON.stringify([s.transport, s.command, s.args, s.url, s.env, s.headers]);
      const prev = out.get(key);
      if (prev) {
        if (!prev.sourceLabel.split(", ").includes(src.label)) prev.sourceLabel += `, ${src.label}`;
        continue;
      }
      const authHeader = Object.keys(s.headers).some((k) => /auth|token|key/i.test(k));
      out.set(key, {
        // HMAC with a per-process key: stable while the control plane runs, no offline fingerprint of secrets.
        id: createHmac("sha256", ID_KEY).update(key).digest("base64url"),
        source: src.id,
        sourceLabel: src.label,
        originalName,
        name: s.name,
        transport: s.transport,
        command: s.command,
        args: s.args.map(maskArg),
        urlDisplay: displayUrl(s.url),
        envKeys: Object.keys(s.env),
        headerKeys: Object.keys(s.headers),
        missingValues: c.missing,
        oauthLikely: s.transport !== "stdio" && !authHeader && !/^https?:\/\/(127\.0\.0\.1|localhost)/.test(s.url ?? ""),
        server: s,
      });
    }
  }
  return [...out.values()];
}
