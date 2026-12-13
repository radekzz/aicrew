import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { McpServer } from "./schemas.ts";
import { isSecretEnvName, registerSecretValues } from "./redact.ts";

/**
 * MCP server registry: `$STUDIO_HOME/mcp.json` (mode 600). It lives in the studio
 * home, which agents and project commands can never read; the control plane edits
 * it, each worker reads its own copy when it starts an agent.
 */
export const MASK = "********";

const McpFile = z.object({ servers: z.array(McpServer).default([]) });

export function mcpPath(home: string): string {
  return join(home, "mcp.json");
}

export function loadMcpServers(home: string): McpServer[] {
  const path = mcpPath(home);
  if (!existsSync(path)) return [];
  const list = McpFile.parse(JSON.parse(readFileSync(path, "utf8"))).servers;
  // Secret values never reach logs or artifacts (only secret-looking keys: NODE_ENV=production stays readable).
  registerSecretValues(list.flatMap(mcpSecretValues));
  return list;
}

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token)$|token|secret|key|auth/i;

/** Values of a server definition that are secrets: secret-looking env keys, auth headers, URL credentials. */
export function mcpSecretValues(s: McpServer): string[] {
  const out = [
    ...Object.entries(s.env).filter(([k]) => isSecretEnvName(k)).map(([, v]) => v),
    ...Object.entries(s.headers).filter(([k]) => SECRET_HEADER.test(k)).flatMap(([, v]) => [v, v.replace(/^(bearer|basic|token)\s+/i, "")]),
  ];
  for (const target of [s.url, ...s.args.map((a) => argUrl(a)?.url)]) {
    if (!target) continue;
    try {
      const u = new URL(target);
      out.push(decodeURIComponent(u.username), decodeURIComponent(u.password), ...[...u.searchParams.values()]);
    } catch {
      /* invalid URL is rejected by the schema */
    }
  }
  return out.filter((v) => v.length >= 8);
}

export function saveMcpServers(home: string, servers: McpServer[]): void {
  const path = mcpPath(home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ servers }, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* windows */
  }
  renameSync(tmp, path);
}

/** URL with password and query values masked (tokens are often passed as ?api_key=). */
export function maskUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (u.password) u.password = MASK;
    if (u.username) u.username = MASK; // https://TOKEN@host
    for (const k of [...u.searchParams.keys()]) u.searchParams.set(k, MASK);
    return u.toString().replace(/%2A/g, "*");
  } catch {
    return MASK;
  }
}

/** URL inside an argument: whole arg or after a `--flag=` prefix. */
const ARG_URL = /^(--?[\w.-]+=)?([a-z][a-z0-9+.-]*:\/\/\S+)$/i;

/** The URL part of an argument when it carries credentials (userinfo or a query string), else null. */
function argUrl(a: string): { prefix: string; url: string } | null {
  const m = ARG_URL.exec(a);
  if (!m) return null;
  try {
    const u = new URL(m[2]);
    return u.username || u.password || u.search ? { prefix: m[1] ?? "", url: m[2] } : null;
  } catch {
    return null;
  }
}

/** An argument with URL credentials masked (postgresql://u:pass@h/db, --dsn=..., https://h/sse?api_key=...). */
export function maskArg(a: string): string {
  const x = argUrl(a);
  return x ? x.prefix + (maskUrl(x.url) ?? MASK) : a;
}

/** For the dashboard and audit: env/header values and URL credentials replaced by MASK (keys stay visible). */
export function maskMcpServer(s: McpServer): McpServer {
  const mask = (r: Record<string, string>) => Object.fromEntries(Object.keys(r).map((k) => [k, MASK]));
  return { ...s, env: mask(s.env), headers: mask(s.headers), url: maskUrl(s.url), args: s.args.map(maskArg) };
}

/**
 * Applies an edit from the dashboard: values left as MASK keep the stored secret,
 * an unchanged masked URL keeps the stored URL. A MASK without a stored value
 * (new or renamed key) is an error rather than a silently empty secret.
 */
export function mergeMcpSecrets(next: McpServer, prev: McpServer | undefined): McpServer {
  const keep = (what: string, n: Record<string, string>, p: Record<string, string> = {}) =>
    Object.fromEntries(
      Object.entries(n).map(([k, v]) => {
        if (v !== MASK) return [k, v];
        if (!(k in p)) throw Object.assign(new Error(`${what} ${k}: enter a value`), { statusCode: 400 });
        return [k, p[k]];
      }),
    );
  const url = prev?.url && next.url === maskUrl(prev.url) ? prev.url : next.url;
  // Arguments shown masked keep their stored value when unchanged.
  // A masked arg is restored from the stored arg with the same masked form. Forms that occur more than once
  // (e.g. two DSNs differing only in the password) are restored only when they stay at exactly the same
  // positions - otherwise there is no way to know which credential goes where, so the user must re-enter it.
  const pool = prev?.args ?? [];
  const positions = (list: string[], form: string, masked: (x: string) => string) => list.map((x, j) => (masked(x) === form ? j : -1)).filter((j) => j >= 0).join(",");
  const used = new Set<number>();
  const args = next.args.map((a, i) => {
    if (!a.includes(MASK) || !argUrl(a)) return a; // only URL args are ever shown masked
    const fail = () => {
      throw Object.assign(new Error(`argument ${i + 1}: enter the full value`), { statusCode: 400 });
    };
    const hits = pool.map((p, j) => (p !== a && maskArg(p) === a ? j : -1)).filter((j) => j >= 0);
    if (hits.length === 0) fail();
    if (hits.length === 1 && !used.has(hits[0])) {
      used.add(hits[0]);
      return pool[hits[0]];
    }
    if (positions(pool, a, maskArg) !== positions(next.args, a, (x) => x) || used.has(i)) fail();
    used.add(i);
    return pool[i];
  });
  return { ...next, url, args, env: keep("env", next.env, prev?.env), headers: keep("header", next.headers, prev?.headers) };
}

/** True when the edit changes what gets launched/contacted (it must be tested and connected again). */
export function mcpLaunchChanged(a: McpServer, b: McpServer): boolean {
  const key = (m: McpServer) => JSON.stringify([m.transport, m.command, m.args, m.url, m.sandbox, m.allowRead]);
  return key(a) !== key(b);
}
