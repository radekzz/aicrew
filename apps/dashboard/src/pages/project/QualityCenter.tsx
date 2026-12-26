import { Fragment, useMemo, useState } from "react";
import { Bug, ChevronDown, ChevronRight, ClipboardCheck, Gauge, Grid3x3, Image as ImageIcon, ShieldCheck, TrendingDown } from "lucide-react";
import { GATE_IDS, type Finding, type GateRow, type ProjectBundle } from "@/lib/types";
import { TONE_CLASSES, toneOf, statusLabel } from "@/lib/status";
import { cn, formatDateTime, formatDuration } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/card";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/misc";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { ScreenshotGallery } from "@/components/shared/Screenshots";

const gateLabel = (g: string) => g.replace(/_/g, " ");

export function QualityCenter({ data, onOpenTask }: { data: ProjectBundle; onOpenTask: (id: string) => void }) {
  const latest = useMemo(() => {
    const m = new Map<string, GateRow>();
    for (const g of data.gates) m.set(g.gate, g);
    return m;
  }, [data.gates]);
  const gateOrder = useMemo(() => [...GATE_IDS.filter((g) => latest.has(g)), ...[...latest.keys()].filter((g) => !(GATE_IDS as readonly string[]).includes(g))], [latest]);

  const criteria = data.criteria;
  const verified = criteria.filter((c) => c.status === "verified").length;
  const unverifiedMandatory = criteria.filter((c) => c.mandatory && c.status !== "verified");
  const openBlocking = data.findings.filter((f) => f.status === "open" && f.blocking).length;
  const passed = [...latest.values()].filter((g) => g.status === "passed").length;
  const failed = [...latest.values()].filter((g) => g.status === "failed" || g.status === "blocked").length;
  const regression = data.gates.filter((g) => g.gate === "regression" || g.gate === "performance");

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Summary label="Gates passed" value={`${passed}/${latest.size}`} tone={failed ? "text-red-300" : passed ? "text-emerald-300" : ""} sub={failed ? `${failed} failed or blocked` : latest.size ? "no failing gates" : "no gate has run yet"} />
        <Summary label="Quality cycles" value={data.project.counters.qualityCycles ?? 0} sub={`budget ${data.project.settings.autonomy.maxQualityCycles}`} />
        <Summary label="Open blocking findings" value={openBlocking} tone={openBlocking ? "text-red-300" : ""} sub={`${data.findings.length} findings total`} />
        <Summary label="Acceptance criteria" value={`${verified}/${criteria.length}`} tone={unverifiedMandatory.length ? "text-amber-300" : verified ? "text-emerald-300" : ""} sub={unverifiedMandatory.length ? `${unverifiedMandatory.length} mandatory not verified` : criteria.length ? "all mandatory verified" : "defined during analysis"} />
      </div>

      <Card>
        <CardHeader title="Quality gates (latest result)" icon={<ShieldCheck />} description="Evidence based: “not executed” is never counted as passed." />
        {gateOrder.length ? (
          <div className="divide-y divide-border/70">
            {gateOrder.map((g) => <GateLine key={g} gate={latest.get(g)!} />)}
          </div>
        ) : (
          <EmptyState compact icon={<ShieldCheck />} title="No gate results yet" description="Gates run in the QUALITY phase after implementation tasks are integrated." />
        )}
      </Card>

      <GateMatrix gates={data.gates} />

      <FindingsTable findings={data.findings} tasks={data.tasks} onOpenTask={onOpenTask} />

      <Card>
        <CardHeader title="Acceptance criteria" icon={<ClipboardCheck />} description="Mandatory criteria must be verified with evidence before delivery; unverified ones are highlighted." />
        {criteria.length ? (
          <div className="overflow-x-auto">
            <table className="stack-table w-full text-[12.5px]">
              <thead className="text-[10.5px] uppercase tracking-wide text-subtle">
                <tr className="border-b border-border">
                  <th className="px-4 py-1.5 text-left font-medium">ID</th>
                  <th className="px-2 py-1.5 text-left font-medium">Criterion</th>
                  <th className="px-2 py-1.5 text-left font-medium">Verification</th>
                  <th className="px-2 py-1.5 text-left font-medium">Status</th>
                  <th className="px-4 py-1.5 text-left font-medium">Evidence</th>
                </tr>
              </thead>
              <tbody>
                {criteria.map((c) => (
                  <tr key={c.id} className={cn("border-b border-border/60 align-top last:border-0", c.status !== "verified" && c.mandatory && "bg-amber-500/[0.04]")}>
                    <td className="px-4 py-2 font-mono text-[11px] text-muted">
                      {c.id}
                      {c.mandatory && <div className="text-[9.5px] uppercase tracking-wide text-amber-300/80">mandatory</div>}
                    </td>
                    <td className="stack-main max-w-md px-2 py-2">
                      {c.text}
                      {c.requirementIds.length > 0 && <div className="mt-0.5 font-mono text-[10.5px] text-subtle">{c.requirementIds.join(", ")}</div>}
                    </td>
                    <td className="px-2 py-2 text-[11.5px] text-muted">{c.verification}</td>
                    <td className="px-2 py-2"><StatusBadge status={c.status} /></td>
                    <td className="max-w-sm px-4 py-2 text-[11.5px] text-muted">{c.evidence ?? <span className="text-amber-300/80">no evidence yet</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState compact icon={<ClipboardCheck />} title="No acceptance criteria yet" description="Requirements analysis derives them from the assignment plus the criteria you provided." />
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader title="Screenshots" icon={<ImageIcon />} description="Captured by visual QA and preview tasks" />
          <div className="p-4">
            <ScreenshotGallery artifacts={data.artifacts} />
          </div>
        </Card>
        <Card>
          <CardHeader title="Regression & performance" icon={<TrendingDown />} />
          {regression.length ? (
            <div className="divide-y divide-border/70">
              {[...regression].reverse().map((g) => (
                <div key={g.id} className="px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="text-[12.5px] font-medium capitalize">{gateLabel(g.gate)}</span>
                    <span className="font-mono text-[10.5px] text-subtle">cycle {g.cycle}</span>
                    <StatusBadge status={g.status} className="ml-auto" />
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-muted">{g.summary}</p>
                </div>
              ))}
            </div>
          ) : (
            <EmptyState compact icon={<Gauge />} title="No regression or performance results" description="Shown once the regression / performance gates run." />
          )}
        </Card>
      </div>
    </div>
  );
}

function Summary({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-border bg-surface/90 px-4 py-3">
      <div className="text-[11px] font-medium uppercase tracking-wider text-muted">{label}</div>
      <div className={cn("mt-1 text-xl font-semibold tabular-nums", tone)}>{value}</div>
      {sub && <div className="text-[11px] text-muted">{sub}</div>}
    </div>
  );
}

function GateLine({ gate: g }: { gate: GateRow }) {
  const [open, setOpen] = useState(false);
  const hasMore = Boolean(g.output || g.command || (g.details && Object.keys(g.details).length));
  return (
    <div>
      <button
        type="button"
        disabled={!hasMore}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={cn("flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-left lg:flex-nowrap", hasMore && "hover:bg-surface-2/50 cursor-pointer")}
      >
        {hasMore ? open ? <ChevronDown className="size-3.5 text-muted" /> : <ChevronRight className="size-3.5 text-muted" /> : <span className="w-3.5" />}
        <span className="flex-1 text-[12.5px] lg:w-36 lg:flex-none font-medium capitalize">{gateLabel(g.gate)}</span>
        <StatusBadge status={g.status} className="w-28 justify-center" />
        <span className="min-w-0 text-[12px] text-muted max-lg:order-1 max-lg:line-clamp-2 max-lg:basis-full lg:flex-1 lg:truncate">{g.summary}</span>
        <span className="font-mono text-[10.5px] text-subtle max-lg:order-2 lg:shrink-0">cycle {g.cycle} · {formatDuration(g.durationMs ?? null)} · {formatDateTime(g.createdAt)}</span>
      </button>
      {open && (
        <div className="space-y-2 px-4 pb-3 sm:px-11">
          {g.command && (
            <div className="break-all font-mono text-[11px] text-muted">
              <span className="text-subtle">$ </span>
              {g.command}
            </div>
          )}
          {g.output && <pre className="max-h-80 overflow-auto rounded-md border border-border bg-[#060a12] p-3 font-mono text-[11px] leading-relaxed text-[#b5c2d6]">{g.output}</pre>}
          {g.details && Object.keys(g.details).length > 0 && <pre className="max-h-56 overflow-auto rounded-md border border-border bg-[#0a101b] p-3 font-mono text-[11px] text-muted">{JSON.stringify(g.details, null, 2)}</pre>}
        </div>
      )}
    </div>
  );
}

function GateMatrix({ gates }: { gates: GateRow[] }) {
  const cycles = [...new Set(gates.map((g) => g.cycle))].sort((a, b) => a - b);
  const ids = [...new Set(gates.map((g) => g.gate))].sort((a, b) => (GATE_IDS as readonly string[]).indexOf(a) - (GATE_IDS as readonly string[]).indexOf(b));
  const cell = new Map<string, GateRow>();
  for (const g of gates) cell.set(`${g.gate}:${g.cycle}`, g);
  return (
    <Card>
      <CardHeader title="Gate history by cycle" icon={<Grid3x3 />} description="Each quality cycle re-runs the gates after repairs" />
      {cycles.length ? (
        <div className="overflow-x-auto p-4">
          <div className="inline-grid gap-1" style={{ gridTemplateColumns: `140px repeat(${cycles.length}, 64px)` }}>
            <div />
            {cycles.map((c) => (
              <div key={c} className="text-center font-mono text-[10.5px] text-subtle">cycle {c}</div>
            ))}
            {ids.map((id) => (
              <Fragment key={id}>
                <div className="truncate pr-2 text-[12px] capitalize text-[#c9d4e5]">{gateLabel(id)}</div>
                {cycles.map((c) => {
                  const g = cell.get(`${id}:${c}`);
                  const tone = g ? toneOf(g.status) : null;
                  return (
                    <Tooltip key={c} content={g ? `${gateLabel(id)} · cycle ${c}: ${statusLabel(g.status)} - ${g.summary}` : null}>
                      <div className={cn("flex h-6 items-center justify-center rounded text-[10px] font-medium", tone ? TONE_CLASSES[tone].badge + " border" : "border border-dashed border-border text-subtle")}>
                        {g ? statusLabel(g.status).replace("not ", "n/") : "·"}
                      </div>
                    </Tooltip>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </div>
      ) : (
        <EmptyState compact title="No gate history yet" />
      )}
    </Card>
  );
}

function FindingsTable({ findings, tasks, onOpenTask }: { findings: Finding[]; tasks: ProjectBundle["tasks"]; onOpenTask: (id: string) => void }) {
  const [source, setSource] = useState("all");
  const [severity, setSeverity] = useState("all");
  const [status, setStatus] = useState("open");
  const [blockingOnly, setBlockingOnly] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const sources = [...new Set(findings.map((f) => f.source))];
  const sevRank: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 };
  const shown = findings
    .filter((f) => (source === "all" || f.source === source) && (severity === "all" || f.severity === severity) && (status === "all" || f.status === status) && (!blockingOnly || f.blocking))
    .sort((a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) || b.createdAt - a.createdAt);

  return (
    <Card>
      <CardHeader
        title="Review, security & visual findings"
        icon={<Bug />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Select ariaLabel="Source" value={source} onValueChange={setSource} options={[{ value: "all", label: "All sources" }, ...sources.map((s) => ({ value: s, label: s }))]} className="h-7 min-w-32 text-xs" />
            <Select ariaLabel="Severity" value={severity} onValueChange={setSeverity} options={[{ value: "all", label: "All severities" }, ...["critical", "major", "minor", "info"].map((s) => ({ value: s, label: s }))]} className="h-7 min-w-32 text-xs" />
            <Select ariaLabel="Status" value={status} onValueChange={setStatus} options={[{ value: "all", label: "Any status" }, { value: "open", label: "Open" }, { value: "resolved", label: "Resolved" }, { value: "superseded", label: "Superseded" }]} className="h-7 min-w-28 text-xs" />
            <label className="flex items-center gap-1.5 text-xs text-muted">
              <Switch checked={blockingOnly} onCheckedChange={setBlockingOnly} ariaLabel="Blocking only" /> Blocking
            </label>
          </div>
        }
      />
      {shown.length ? (
        <div className="overflow-x-auto">
          <table className="stack-table w-full text-[12.5px]">
            <thead className="text-[10.5px] uppercase tracking-wide text-subtle">
              <tr className="border-b border-border">
                <th className="px-4 py-1.5 text-left font-medium">Severity</th>
                <th className="px-2 py-1.5 text-left font-medium">Finding</th>
                <th className="px-2 py-1.5 text-left font-medium">Location</th>
                <th className="px-2 py-1.5 text-left font-medium">Source</th>
                <th className="px-2 py-1.5 text-left font-medium">Status</th>
                <th className="px-4 py-1.5 text-left font-medium">Task</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((f) => (
                <Fragment key={f.id}>
                  <tr onClick={() => setExpanded(expanded === f.id ? null : f.id)} className="cursor-pointer border-b border-border/60 align-top hover:bg-surface-2/50">
                    <td className="px-4 py-2">
                      <Badge tone={toneOf(f.severity)} className="capitalize">{f.severity}</Badge>
                      {f.blocking && <div className="mt-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-red-300">blocking</div>}
                    </td>
                    <td className="stack-main max-w-md px-2 py-2">
                      <div className="font-medium">{f.title}</div>
                      <div className="line-clamp-1 text-[11.5px] text-muted">{f.description}</div>
                    </td>
                    <td className="px-2 py-2 font-mono max-sm:break-all text-[11px] text-muted">{f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "–"}</td>
                    <td className="px-2 py-2 text-[11.5px]">{f.source}</td>
                    <td className="px-2 py-2"><StatusBadge status={f.status} /></td>
                    <td className="px-4 py-2">
                      {f.taskId && taskById.get(f.taskId) ? (
                        <button type="button" onClick={(e) => (e.stopPropagation(), onOpenTask(f.taskId!))} className="font-mono text-[11px] text-sky-300 hover:underline cursor-pointer">
                          {taskById.get(f.taskId)!.key}
                        </button>
                      ) : (
                        "–"
                      )}
                    </td>
                  </tr>
                  {expanded === f.id && (
                    <tr className="border-b border-border/60 bg-surface-2/30">
                      <td />
                      <td colSpan={5} className="stack-main space-y-2 px-2 py-3 text-[12px]">
                        <p className="whitespace-pre-wrap text-[#cdd6e4]">{f.description}</p>
                        {f.evidence && (
                          <div>
                            <div className="text-[10.5px] uppercase tracking-wide text-subtle">Evidence</div>
                            <pre className="mt-0.5 max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-[#0a101b] p-2 font-mono text-[11px] text-muted">{f.evidence}</pre>
                          </div>
                        )}
                        {f.suggestion && (
                          <div>
                            <div className="text-[10.5px] uppercase tracking-wide text-subtle">Suggestion</div>
                            <p className="text-emerald-200/90">{f.suggestion}</p>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState compact icon={<Bug />} title={findings.length ? "No findings match the filters" : "No findings reported"} description={findings.length ? undefined : "Code review, security review and visual QA findings appear here."} />
      )}
    </Card>
  );
}
