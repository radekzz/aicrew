import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { McpServer } from "@aicrew/shared";
import { readableGrantProblem, workspaceKeepPaths, wrapCommand } from "./sandbox.ts";
import { reapTagged, newProcTag, PROC_TAG_VAR } from "./runner.ts";

/**
 * Launch command for a stdio MCP server. With sandbox=true it runs inside the OS
 * sandbox: credential stores, the studio home and other projects stay unreadable;
 * writes only to the task workspace, caches and temp; network allowed (servers talk
 * to their APIs). Readable extras: the folders of absolute paths in command/args
 * (the server's own program) and the server's allowRead list.
 */
export function mcpLaunch(m: McpServer, cwd: string): { command: string; args: string[]; env: Record<string, string>; sandboxed: boolean; dropped: string[] } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", ...m.env };
  const command = m.command ?? "";
  if (!m.sandbox) return { command, args: m.args, env, sandboxed: false, dropped: [] };
  // The server's own program: its folder when that is safe to expose, else just the file.
  // Grants that would expose credentials, the studio home or whole personal/project roots
  // are dropped (fail closed) - an allow rule would override the sandbox's deny rules.
  const grants: string[] = [];
  const dropped: string[] = [];
  for (const a of [command, ...m.args].filter((x) => isAbsolute(x) && existsSync(x))) {
    const candidates = statSync(a).isDirectory() ? [a] : [dirname(a), a];
    const ok = candidates.find((c) => readableGrantProblem(c) === null);
    if (ok) grants.push(ok);
    else dropped.push(a);
  }
  for (const r of m.allowRead) {
    if (readableGrantProblem(r) === null) grants.push(r);
    else dropped.push(r);
  }
  const w = wrapCommand(command, m.args, {
    writablePaths: [cwd],
    readablePaths: [...workspaceKeepPaths(cwd).slice(1), ...grants],
    allowNetwork: true,
  });
  return { command: w.file, args: w.args, env, sandboxed: w.sandboxed, dropped };
}

/**
 * Connection test: starts the server (exactly as an agent would get it) or calls the
 * http endpoint, performs the MCP initialize handshake and lists the tools.
 */
export async function probeMcpServer(m: McpServer, cwd: string, timeoutMs = 20_000): Promise<{ ok: boolean; tools: string[]; error?: string; sandboxed: boolean }> {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aicrew-studio", version: "0.1.0" } } };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
  if (m.transport !== "stdio") {
    try {
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", ...m.headers };
      const post = async (body: unknown, extra: Record<string, string> = {}) => {
        const r = await fetch(m.url!, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
        const text = await r.text();
        if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
        const json = text.trim().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}");
        return { body: JSON.parse(json) as Record<string, any>, session: r.headers.get("mcp-session-id") };
      };
      const a = await post(init);
      if (a.body.error) throw new Error(String(a.body.error.message));
      const extra: Record<string, string> = a.session ? { "mcp-session-id": a.session } : {};
      await fetch(m.url!, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
      const b = await post(list, extra);
      return { ok: true, tools: ((b.body.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name), sandboxed: false };
    } catch (e) {
      return { ok: false, tools: [], error: (e as Error).message, sandboxed: false };
    }
  }
  const launch = mcpLaunch(m, cwd);
  const tag = newProcTag();
  return new Promise((resolveP) => {
    const child = spawn(launch.command, launch.args, { cwd, env: { ...launch.env, [PROC_TAG_VAR]: tag }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let done = false;
    const finish = (r: { ok: boolean; tools: string[]; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      void reapTagged(tag, 1000);
      resolveP({ ...r, sandboxed: launch.sandboxed });
    };
    const timer = setTimeout(() => finish({ ok: false, tools: [], error: `no answer within ${Math.round(timeoutMs / 1000)} s${err ? `: ${err.slice(-300)}` : ""}` }), timeoutMs);
    child.on("error", (e) => finish({ ok: false, tools: [], error: e.message }));
    child.on("exit", (code) => finish({ ok: false, tools: [], error: `server exited (${code})${err ? `: ${err.slice(-300)}` : ""}` }));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => (err = (err + String(d)).slice(-4000)));
    child.stdout.on("data", (d) => {
      out += String(d);
      const lines = out.split("\n");
      out = lines.pop() ?? ""; // keep the incomplete tail
      for (const line of lines) {
        try {
          const msg = JSON.parse(line) as Record<string, any>;
          if (msg.id === 1) {
            child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
            child.stdin.write(JSON.stringify(list) + "\n");
          } else if (msg.id === 2) {
            if (msg.error) finish({ ok: false, tools: [], error: String(msg.error.message) });
            else finish({ ok: true, tools: ((msg.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name) });
          }
        } catch {
          /* partial line */
        }
      }
    });
    child.stdin.write(JSON.stringify(init) + "\n");
  });
}
