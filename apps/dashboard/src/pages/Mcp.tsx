import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Download, Pencil, Plug, PlugZap, Plus, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import type { McpCandidate, McpServer, McpTestResult } from "@/lib/types";
import { cn, errorMessage } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/misc";
import { PageHeader } from "@/components/shared/PageHeader";

const MASK = "********";

interface Draft {
  name: string;
  description: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
  sandbox: boolean;
  allowRead: string;
}

const EMPTY: Draft = { name: "", description: "", transport: "stdio", command: "npx", args: "", env: "", url: "", headers: "", sandbox: true, allowRead: "" };

const toLines = (r: Record<string, string>, sep: string) => Object.entries(r).map(([k, v]) => `${k}${sep}${v}`).join("\n");
const fromLines = (text: string, sep: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const i = l.indexOf(sep);
        return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + sep.length).trim()];
      }),
  );

function draftOf(m: McpServer): Draft {
  return {
    name: m.name,
    description: m.description,
    transport: m.transport,
    command: m.command ?? "",
    args: m.args.join("\n"),
    env: toLines(m.env, "="),
    url: m.url ?? "",
    headers: toLines(m.headers, ": "),
    sandbox: m.sandbox,
    allowRead: m.allowRead.join("\n"),
  };
}

function bodyOf(d: Draft) {
  const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  return {
    description: d.description.trim(),
    transport: d.transport,
    ...(d.transport === "stdio" ? { command: d.command.trim(), args: lines(d.args), env: fromLines(d.env, "="), sandbox: d.sandbox, allowRead: lines(d.allowRead) } : { url: d.url.trim(), headers: fromLines(d.headers, ":") }),
  };
}

function Editor({ initial, open, onOpenChange }: { initial: McpServer | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(initial ? draftOf(initial) : EMPTY);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((p) => ({ ...p, [k]: v }));
  const save = useMutation({
    mutationFn: () => api.put<McpServer & { disconnectedByEdit?: boolean }>(`/api/mcp/${encodeURIComponent(d.name.trim())}${initial ? "" : "?create=1"}`, bodyOf(d)),
    onSuccess: (m) => {
      void qc.invalidateQueries({ queryKey: ["mcp"] });
      if (m.disconnectedByEdit) toast.warning(`Saved ${m.name}. The launch changed, so it was disconnected: test it and connect it again.`);
      else toast.success(initial ? `Saved ${m.name}` : `Added ${m.name} (disconnected). Test it, then connect it.`);
      onOpenChange(false);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        wide
        title={initial ? `Edit MCP server ${initial.name}` : "Add MCP server"}
        description="Tools the studio's agents can call. A new server starts disconnected."
        footer={
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button onClick={() => save.mutate()} disabled={!d.name.trim() || save.isPending}><Check className="size-3.5" /> Save</Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <Label htmlFor="mcp-name">Name</Label>
            <Input id="mcp-name" value={d.name} disabled={Boolean(initial)} onChange={(e) => set("name", e.target.value.toLowerCase())} placeholder="github" className="font-mono" />
            <FieldHint>Lowercase, digits, - and _. Agents see tools as <span className="font-mono">mcp__{d.name || "name"}__tool</span>.</FieldHint>
          </div>
          <div>
            <Label>Transport</Label>
            <div className="flex gap-2" role="radiogroup" aria-label="Transport">
              {(["stdio", "http", "sse"] as const).map((t) => (
                <button key={t} type="button" role="radio" aria-checked={d.transport === t} onClick={() => set("transport", t)} className={cn("flex-1 cursor-pointer rounded-md border px-3 py-1.5 text-[12.5px]", d.transport === t ? "border-sky-500/60 bg-sky-500/8" : "border-border-strong hover:bg-surface-2")}>
                  {t === "stdio" ? "Local command" : t === "http" ? "HTTP" : "SSE"}
                </button>
              ))}
            </div>
          </div>
          <div className="md:col-span-2">
            <Label htmlFor="mcp-desc">Description</Label>
            <Input id="mcp-desc" value={d.description} onChange={(e) => set("description", e.target.value)} placeholder="What the tools are for" />
          </div>
          {d.transport === "stdio" ? (
            <>
              <div>
                <Label htmlFor="mcp-cmd">Command</Label>
                <Input id="mcp-cmd" value={d.command} onChange={(e) => set("command", e.target.value)} placeholder="npx" className="font-mono" />
              </div>
              <div>
                <Label htmlFor="mcp-args">Arguments (one per line)</Label>
                <Textarea id="mcp-args" rows={3} value={d.args} onChange={(e) => set("args", e.target.value)} placeholder={"-y\n@modelcontextprotocol/server-github"} className="font-mono" />
              </div>
              <div>
                <Label htmlFor="mcp-env">Environment / secrets (KEY=value per line)</Label>
                <Textarea id="mcp-env" rows={3} value={d.env} onChange={(e) => set("env", e.target.value)} placeholder="GITHUB_PERSONAL_ACCESS_TOKEN=ghp_..." className="font-mono" />
                <FieldHint>Stored in the studio home (mode 600), shown masked; keep <span className="font-mono">{MASK}</span> to leave a value unchanged. Only the server process gets them. Prefer tokens with the least rights.</FieldHint>
              </div>
              <div>
                <Label htmlFor="mcp-read">Extra readable folders (one per line)</Label>
                <Textarea id="mcp-read" rows={3} value={d.allowRead} onChange={(e) => set("allowRead", e.target.value)} placeholder="/Users/me/tools/my-mcp" className="font-mono" disabled={!d.sandbox} />
                <FieldHint>Absolute paths only. The server's own program folder (absolute paths in command/arguments) is readable automatically. Folders that would expose credentials, the studio home, your whole home/Desktop or the projects root are refused.</FieldHint>
              </div>
              <div className="md:col-span-2 flex items-start gap-3 rounded-md border border-border-strong p-3">
                <Switch checked={d.sandbox} onCheckedChange={(v) => set("sandbox", v)} ariaLabel="Run in OS sandbox" />
                <div className="text-[12.5px]">
                  <div className="font-medium">Run in OS sandbox (recommended)</div>
                  <div className="text-muted">The server cannot read credentials (~/.ssh, ~/.aws…), the studio home or other projects, and writes only to the task's workspace, caches and temp. Network is allowed. Turn off only for a server you fully trust that needs more of your disk.</div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="md:col-span-2">
                <Label htmlFor="mcp-url">URL</Label>
                <Input id="mcp-url" value={d.url} onChange={(e) => set("url", e.target.value)} placeholder="https://mcp.example.com/mcp" className="font-mono" />
              </div>
              <div className="md:col-span-2">
                <Label htmlFor="mcp-headers">Headers (Name: value per line)</Label>
                <Textarea id="mcp-headers" rows={3} value={d.headers} onChange={(e) => set("headers", e.target.value)} placeholder="Authorization: Bearer ..." className="font-mono" />
                <FieldHint>Stored masked like secrets. Remote servers run outside the studio's sandbox; their tools act with these credentials.</FieldHint>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ServerCard({ m, onEdit }: { m: McpServer; onEdit: () => void }) {
  const qc = useQueryClient();
  const [test, setTest] = useState<McpTestResult | null>(null);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.post<McpServer>(`/api/mcp/${m.name}/connection`, { enabled }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["mcp"] });
      toast.success(r.enabled ? `${r.name} connected: agents get its tools from their next task` : `${r.name} disconnected`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const runTest = useMutation({
    mutationFn: () => api.post<McpTestResult>(`/api/mcp/${m.name}/test`, {}),
    onSuccess: setTest,
    onError: (e) => toast.error(errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/api/mcp/${m.name}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["mcp"] });
      toast.success(`Removed ${m.name}`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Card className={cn(m.enabled && "border-emerald-500/30")}>
      <div className="flex flex-wrap items-start gap-3 p-4 md:flex-nowrap">
        <div className={cn("mt-0.5 rounded-md p-1.5", m.enabled ? "bg-emerald-500/15 text-emerald-300" : "bg-surface-3 text-muted")}>{m.enabled ? <PlugZap className="size-4" /> : <Plug className="size-4" />}</div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[13.5px] font-medium">{m.name}</span>
            <Badge tone={m.enabled ? "green" : "slate"}>{m.enabled ? "connected" : "disconnected"}</Badge>
            <Badge tone="slate">{m.transport === "stdio" ? "local" : m.transport}</Badge>
            {m.transport === "stdio" && (m.sandbox ? <Badge tone="blue"><ShieldCheck className="mr-1 inline size-3" />sandboxed</Badge> : <Badge tone="amber"><ShieldAlert className="mr-1 inline size-3" />no sandbox</Badge>)}
          </div>
          {m.description && <div className="mt-0.5 text-[12.5px] text-muted">{m.description}</div>}
          <div className="mt-1 truncate font-mono text-[11.5px] text-subtle">{m.transport === "stdio" ? [m.command, ...m.args].join(" ") : m.url}</div>
          {test && (
            <div className={cn("mt-2 rounded-md border px-3 py-2 text-[12px]", test.ok ? "border-emerald-500/30 bg-emerald-500/8 text-emerald-200" : "border-red-500/30 bg-red-500/8 text-red-200")}>
              {test.ok ? <>Works{test.sandboxed ? " (in sandbox)" : ""}: {test.tools.length} tool(s) <span className="font-mono">{test.tools.join(", ")}</span></> : <>Failed: <span className="font-mono">{test.error}</span></>}
              {!test.ok && m.transport !== "stdio" && Object.keys(m.headers).length === 0 && !(m.url ?? "").includes(MASK) && /40[13]/.test(test.error ?? "") && (
                <div className="mt-1.5 text-amber-200">
                  This server needs a sign-in (OAuth). Sign in once in a terminal with the same definition the agents get (not verified for every server):
                  <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-black/30 p-2 font-mono text-[11px] text-[#c9d4e5]">{signInCommand(m)}</pre>
                  Alternatively add an API token as an Authorization header if the service offers one.
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-end">
          <Button size="sm" variant="outline" onClick={() => runTest.mutate()} disabled={runTest.isPending}>{runTest.isPending ? "Testing…" : "Test"}</Button>
          <Button size="icon-sm" variant="ghost" aria-label={`Edit ${m.name}`} onClick={onEdit}><Pencil className="size-3.5" /></Button>
          <Button size="icon-sm" variant="ghost" aria-label={`Remove ${m.name}`} onClick={() => confirm(`Remove MCP server ${m.name}?`) && del.mutate()}><Trash2 className="size-3.5" /></Button>
          <div className="ml-1 flex items-center gap-2 border-l border-border pl-3">
            <span className="text-[12px] text-muted">{m.enabled ? "Connected" : "Connect"}</span>
            <Switch checked={m.enabled} onCheckedChange={(v) => toggle.mutate(v)} ariaLabel={`${m.enabled ? "Disconnect" : "Connect"} ${m.name}`} />
          </div>
        </div>
      </div>
    </Card>
  );
}

function ImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["mcp-discover"], queryFn: () => api.get<McpCandidate[]>("/api/mcp/discover"), enabled: open });
  const [picked, setPicked] = useState<string[]>([]);
  const run = useMutation({
    mutationFn: () => api.post<{ imported: string[] }>("/api/mcp/import", { ids: picked }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["mcp"] });
      toast.success(`Imported ${r.imported.join(", ")} (disconnected). Test them, then connect.`);
      onOpenChange(false);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const list = q.data ?? [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        wide
        title="Import MCP servers"
        description="Servers you already set up in VS Code, Cursor, Claude Code, Claude Desktop or Codex. Imported servers start disconnected."
        footer={
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button onClick={() => run.mutate()} disabled={!picked.length || run.isPending}>Import {picked.length || ""}</Button>
          </>
        }
      >
        {q.isLoading ? (
          <Skeleton className="h-24" />
        ) : !list.length ? (
          <EmptyState icon={<Plug />} title="Nothing found" description="No MCP servers in VS Code, Cursor, Claude Code, Claude Desktop or Codex configuration on this machine." compact />
        ) : (
          <ul className="space-y-2">
            {list.map((c) => {
              const on = picked.includes(c.id);
              return (
                <li key={c.id}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    disabled={c.alreadyAdded}
                    onClick={() => setPicked((p) => (on ? p.filter((x) => x !== c.id) : [...p, c.id]))}
                    className={cn("w-full cursor-pointer rounded-md border p-3 text-left disabled:cursor-default disabled:opacity-50", on ? "border-sky-500/60 bg-sky-500/8" : "border-border-strong hover:bg-surface-2")}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={cn("flex size-4 items-center justify-center rounded border", on ? "border-sky-400 bg-sky-500 text-slate-950" : "border-border-strong")}>{on && <Check className="size-3" />}</span>
                      <span className="font-mono text-[13px] font-medium">{c.name}</span>
                      <Badge tone="slate">{c.transport === "stdio" ? "local" : c.transport}</Badge>
                      {c.alreadyAdded && <Badge tone="green">already added</Badge>}
                      {c.oauthLikely && <Badge tone="amber">needs sign-in (OAuth)</Badge>}
                      {c.missingValues.length > 0 && <Badge tone="amber">fill in {c.missingValues.join(", ")}</Badge>}
                      <span className="ml-auto text-[11px] text-subtle">from {c.sourceLabel}</span>
                    </div>
                    <div className="mt-1 truncate pl-6 font-mono text-[11.5px] text-subtle">{c.transport === "stdio" ? [c.command, ...c.args].join(" ") : c.urlDisplay}</div>
                    {(c.envKeys.length > 0 || c.headerKeys.length > 0) && <div className="pl-6 text-[11px] text-muted">values copied (hidden): {[...c.envKeys, ...c.headerKeys].join(", ")}</div>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-3 text-[11.5px] text-subtle">
          Only the MCP sections of those files are read; values are copied into the studio's mode-600 registry and never shown here. Account connectors from claude.ai (e.g. Claude Docs) live in your claude.ai account, not in these files, and cannot be used by the studio's agents.
        </p>
      </DialogContent>
    </Dialog>
  );
}

/** One-time OAuth sign-in for a remote server, with exactly the definition agents get. */
function signInCommand(m: McpServer): string {
  const cfg = JSON.stringify({ mcpServers: { [m.name]: { type: m.transport, url: m.url } } }).replace(/'/g, "'\\''");
  return `claude --strict-mcp-config --mcp-config '${cfg}'   # then type /mcp → ${m.name} → Authenticate`;
}

export default function McpPage() {
  const q = useQuery({ queryKey: ["mcp"], queryFn: () => api.get<McpServer[]>("/api/mcp") });
  const [editing, setEditing] = useState<McpServer | null | "new">(null);
  const [importing, setImporting] = useState(false);
  return (
    <div className="mx-auto max-w-[1200px] space-y-4 p-4 sm:p-6">
      <PageHeader
        title="MCP servers"
        icon={<PlugZap />}
        description="Connect tools (GitHub, databases, docs, design files…) for the agents. Connected servers are offered to every project's Claude Code agents unless a project narrows the list; disconnect any time."
        actions={
          <>
            <Button variant="outline" onClick={() => setImporting(true)}><Download className="size-3.5" /> Import from VS Code…</Button>
            <Button onClick={() => setEditing("new")}><Plus className="size-3.5" /> Add server</Button>
          </>
        }
      />
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <Skeleton className="h-32" />
      ) : q.data.length === 0 ? (
        <EmptyState icon={<Plug />} title="No MCP servers yet" description="Add one, test it, then connect it. Example: command npx, arguments -y and @modelcontextprotocol/server-github, env GITHUB_PERSONAL_ACCESS_TOKEN=…" action={<Button onClick={() => setEditing("new")}><Plus className="size-3.5" /> Add server</Button>} />
      ) : (
        <div className="space-y-2.5">{q.data.map((m) => <ServerCard key={m.name} m={m} onEdit={() => setEditing(m)} />)}</div>
      )}
      <p className="text-[11.5px] leading-relaxed text-subtle">
        MCP tools are used by Claude Code agents; Codex/OpenCode/Ollama tasks run without them. Connect/disconnect applies from the next agent task. In distributed mode each worker uses its own <span className="font-mono">mcp.json</span> in its studio home.
      </p>
      {importing && <ImportDialog open onOpenChange={setImporting} />}
      {editing && <Editor key={editing === "new" ? "new" : editing.name} initial={editing === "new" ? null : editing} open onOpenChange={(o) => !o && setEditing(null)} />}
    </div>
  );
}
