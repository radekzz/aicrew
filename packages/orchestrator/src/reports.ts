import type { AnalysisOutput } from "@aicrew/shared";
import type { CriterionRow, Project, Store } from "@aicrew/persistence";

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const dur = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`);

export function renderRequirements(p: Project, a: AnalysisOutput): string {
  return [
    `# Requirements: ${p.name}`,
    "",
    "## Original assignment",
    "",
    p.assignment,
    "",
    "## Summary",
    "",
    a.productSummary,
    "",
    `Project type: ${a.projectType}; target platforms: ${a.targetPlatforms.join(", ") || "n/a"}`,
    "",
    "## Requirements",
    "",
    ...a.requirements.map((r) => `- **${r.id}** (${r.priority}) ${r.text}`),
    "",
    "## Assumptions",
    "",
    ...(a.assumptions.length ? a.assumptions.map((x) => `- ${x}`) : ["_none_"]),
    "",
    "## Risks",
    "",
    ...(a.risks.length ? a.risks.map((x) => `- ${x}`) : ["_none_"]),
    "",
  ].join("\n");
}

export function renderAcceptance(criteria: CriterionRow[]): string {
  return [
    "# Acceptance criteria",
    "",
    "| ID | Mandatory | Criterion | Verification | Status | Evidence |",
    "|---|---|---|---|---|---|",
    ...criteria.map((c) => `| ${c.id} | ${c.mandatory ? "yes" : "no"} | ${esc(c.text)} | ${c.verification} | ${c.status} | ${esc(c.evidence ?? "")} |`),
    "",
  ].join("\n");
}

function common(store: Store, p: Project): string[] {
  const tasks = store.listTasks(p.id);
  const execs = store.listExecutions({ projectId: p.id, limit: 5000 });
  const gates = store.latestGates(p.id);
  const criteria = store.listCriteria(p.id);
  const findings = store.listFindings(p.id).filter((f) => f.status === "open" && (f.blocking || f.severity === "critical" || f.severity === "major"));
  const artifacts = store.listArtifacts(p.id);
  const byProvider = new Map<string, { n: number; ok: number; ms: number; inTok: number; outTok: number }>();
  for (const e of execs) {
    const k = e.provider ?? "system";
    const v = byProvider.get(k) ?? { n: 0, ok: 0, ms: 0, inTok: 0, outTok: 0 };
    v.n++;
    if (e.status === "succeeded") v.ok++;
    v.ms += e.durationMs ?? 0;
    v.inTok += Number(e.usage?.inputTokens ?? 0);
    v.outTok += Number(e.usage?.outputTokens ?? 0);
    byProvider.set(k, v);
  }
  const elapsed = (p.completedAt ?? Date.now()) - p.createdAt;
  return [
    `- Status: **${p.status}** (phase ${p.phase})`,
    `- Repository: \`${p.repoPath ?? "n/a"}\` (integration branch \`studio/integration\`), home worker ${p.homeWorkerId ?? "n/a"}`,
    `- Adapter: ${p.adapter ?? "n/a"}; elapsed: ${dur(elapsed)}`,
    `- Tasks: ${tasks.length} total, ${tasks.filter((t) => t.status === "COMPLETED").length} completed, ${tasks.filter((t) => t.status === "BLOCKED").length} blocked, ${tasks.filter((t) => t.status === "CANCELLED").length} cancelled`,
    "",
    "## Quality gates (latest evidence)",
    "",
    "| Gate | Status | Evidence |",
    "|---|---|---|",
    ...gates.map((g) => `| ${g.gate} | ${g.status} | ${esc(g.summary)} |`),
    "",
    "Status meaning: `passed` verified by evidence; `failed`; `not_applicable`; `not_executed` (no evidence, NOT a pass); `blocked` (tooling unavailable).",
    "",
    "## Acceptance criteria",
    "",
    ...criteria.map((c) => `- [${c.status === "verified" ? "x" : " "}] **${c.id}** ${c.text} — _${c.status}_${c.evidence ? `: ${c.evidence.slice(0, 300)}` : ""}`),
    "",
    "## Open significant findings",
    "",
    ...(findings.length ? findings.map((f) => `- [${f.source}/${f.severity}${f.blocking ? "/blocking" : ""}] ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`) : ["_none_"]),
    "",
    "## Execution statistics (actual, from the event store)",
    "",
    "| Provider | Executions | Succeeded | Total time | Input tokens | Output tokens |",
    "|---|---|---|---|---|---|",
    ...[...byProvider.entries()].map(([k, v]) => `| ${k} | ${v.n} | ${v.ok} | ${dur(v.ms)} | ${v.inTok || "n/a"} | ${v.outTok || "n/a"} |`),
    "",
    "Token counts are as reported by the CLIs; subscription quota usage is not exposed by the providers and is therefore not reported.",
    "",
    "## Artifacts",
    "",
    ...(artifacts.length ? artifacts.slice(0, 60).map((a) => `- ${a.kind}: ${a.name} (${a.workerId ?? "?"}:${a.workerPath})`) : ["_none_"]),
    "",
  ];
}

export function finalReport(store: Store, p: Project): string {
  const unverified = store.latestGates(p.id).filter((g) => g.status === "not_executed" || g.status === "blocked");
  return [
    `# Final delivery report: ${p.name}`,
    "",
    ...common(store, p),
    "## Unverified items",
    "",
    ...(unverified.length ? unverified.map((g) => `- ${g.gate}: ${g.status} — ${g.summary}`) : ["_none_"]),
    "",
    "Automated checks cannot conclusively prove subjective visual or gameplay quality; screenshots are provided for human judgement.",
    "",
  ].join("\n");
}

export function blockerReport(store: Store, p: Project, reason: string): string {
  const blocked = store.listTasks(p.id).filter((t) => t.status === "BLOCKED");
  return [
    `# Blocker report: ${p.name}`,
    "",
    `**Reason:** ${reason}`,
    "",
    "All completed work is preserved on the integration branch; the project can be resumed after the blocker is addressed (dashboard → Retry).",
    "",
    "## Blocked tasks",
    "",
    ...(blocked.length ? blocked.map((t) => `### ${t.key}: ${t.title}\n\n${t.blockedReason ?? ""}\n`) : ["_none_"]),
    "",
    "## What a human may need to do",
    "",
    "- Install missing tooling or credentials named above, or adjust requirements that conflict.",
    "- Then use Retry/Resume; the studio continues from the persisted state.",
    "",
    ...common(store, p),
  ].join("\n");
}
