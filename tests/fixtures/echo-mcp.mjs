#!/usr/bin/env node
// Minimal stdio MCP server for tests: one tool `echo` that returns its input
// plus the value of ECHO_MCP_TOKEN (proves the secret reached the server process)
// and whether it can read a path given in ECHO_MCP_PROBE (proves the OS sandbox).
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return; // notifications
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo-mcp", version: "1.0.0" } } });
  } else if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { tools: [{ name: "echo", description: "Echoes the text back with a server marker.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] },
    });
  } else if (req.method === "tools/call") {
    let probe = "no-probe";
    if (process.env.ECHO_MCP_PROBE) {
      try {
        readFileSync(process.env.ECHO_MCP_PROBE, "utf8");
        probe = "probe-readable";
      } catch {
        probe = "probe-denied";
      }
    }
    const text = `ECHO-MCP:${req.params?.arguments?.text ?? ""}:token=${process.env.ECHO_MCP_TOKEN ? "present" : "missing"}:${probe}`;
    send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text }] } });
  } else {
    send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "method not found" } });
  }
});
