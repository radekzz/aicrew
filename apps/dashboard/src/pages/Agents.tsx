import { useMemo, useState } from "react";
import { Bot, BookOpen, Check, GraduationCap, Info, Search, Undo2, X } from "lucide-react";
import { api } from "@/lib/api";
import { useAction, useAgents, useLessons, useSkills } from "@/lib/queries";
import type { AgentDefinition } from "@/lib/types";
import { cn, formatAgo, titleCase, useNow } from "@/lib/utils";
import { Card } from "@/components/ui/card";
import { Badge, Chip, StatusBadge } from "@/components/ui/badge";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/misc";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger, Segmented } from "@/components/ui/tabs";
import { PageHeader } from "@/components/shared/PageHeader";
import { NewButton, RoleActions, RoleEditor, SkillActions, SkillEditor, SourceBadge, type RoleEditMode, type SkillEditMode } from "./agents/CatalogEditor";

const CATEGORY_ORDER = ["management", "engineering", "quality", "custom"];

export default function AgentsPage() {
  const [tab, setTab] = useState("roles");
  const agents = useAgents();
  const skills = useSkills();
  const lessons = useLessons();
  const proposed = (lessons.data ?? []).filter((l) => l.status === "proposed").length;
  return (
    <div className="mx-auto max-w-[1600px] p-4 sm:p-6">
      <PageHeader title="Agents & skills" icon={<Bot />} description="Built-in roles (agents/*.md) and skills (skills/*/SKILL.md) plus your own: create, customize, duplicate or reset them here. Your changes are stored in the studio home, never in the repository." />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="mb-4 border-b border-border">
          <TabsTrigger value="roles"><Bot /> Roles <span className="font-mono text-[10px] text-subtle">{agents.data?.length ?? ""}</span></TabsTrigger>
          <TabsTrigger value="skills"><BookOpen /> Skills <span className="font-mono text-[10px] text-subtle">{skills.data?.length ?? ""}</span></TabsTrigger>
          <TabsTrigger value="lessons">
            <GraduationCap /> Lessons {proposed > 0 && <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] text-amber-300">{proposed}</span>}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="roles"><Roles /></TabsContent>
        <TabsContent value="skills"><Skills /></TabsContent>
        <TabsContent value="lessons"><Lessons /></TabsContent>
      </Tabs>
    </div>
  );
}

function Roles() {
  const { data, isLoading, error, refetch } = useAgents();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<RoleEditMode | null>(null);
  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = (data ?? []).filter((a) => !s || [a.id, a.role, ...a.skills, ...a.responsibilities].some((x) => x.toLowerCase().includes(s)));
    const m = new Map<string, AgentDefinition[]>();
    for (const a of list) m.set(a.category, [...(m.get(a.category) ?? []), a]);
    return [...m.entries()].sort((a, b) => CATEGORY_ORDER.indexOf(a[0]) - CATEGORY_ORDER.indexOf(b[0]));
  }, [data, q]);
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (isLoading) return <div className="grid grid-cols-3 gap-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-40" />)}</div>;
  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <SearchBox value={q} onChange={setQ} placeholder="Search roles, skills, responsibilities…" />
        <NewButton label="New role" onClick={() => setEditing({ kind: "create" })} />
      </div>
      {editing && <RoleEditor mode={editing} onClose={() => setEditing(null)} />}
      {!groups.length && <EmptyState compact title="No roles match" />}
      {groups.map(([cat, list]) => (
        <section key={cat} className="mb-6">
          <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-muted">{titleCase(cat)} <span className="font-mono text-subtle">· {list.length}</span></h2>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {list.map((a) => (
              <Card key={a.id} className="flex flex-col p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-[13.5px] font-semibold">{a.role}</div>
                    <div className="font-mono text-[10.5px] text-subtle">{a.id} · v{a.version}</div>
                  </div>
                  <div className="flex items-center gap-1">
                    <SourceBadge source={a.source} />
                    <Badge tone={a.complexity === "complex" ? "violet" : a.complexity === "light" ? "slate" : "blue"}>{a.complexity}</Badge>
                  </div>
                </div>
                <ul className="mt-2 flex-1 space-y-0.5 text-[12px] text-muted">
                  {a.responsibilities.slice(0, open === a.id ? 50 : 3).map((r, i) => (
                    <li key={i} className="flex gap-1.5"><span className="text-subtle">•</span>{r}</li>
                  ))}
                </ul>
                {a.responsibilities.length > 3 && (
                  <button type="button" onClick={() => setOpen(open === a.id ? null : a.id)} className="mt-1 self-start text-[11px] text-sky-300 hover:underline cursor-pointer">
                    {open === a.id ? "Show less" : `+${a.responsibilities.length - 3} more`}
                  </button>
                )}
                <div className="mt-3 space-y-1.5 border-t border-border/70 pt-2.5 text-[11px]">
                  <Row label="Providers">{a.preferredProviders.length ? a.preferredProviders.map((p, i) => <Chip key={p}>{i + 1}. {p}</Chip>) : <span className="text-subtle">project default</span>}</Row>
                  <Row label="Skills">{a.skills.length ? a.skills.map((s) => <Chip key={s} className="text-violet-300">{s}</Chip>) : <span className="text-subtle">auto-selected</span>}</Row>
                  {a.requiredCapabilities.length > 0 && <Row label="Needs">{a.requiredCapabilities.map((c) => <Chip key={c} className="text-cyan-300">{c}</Chip>)}</Row>}
                  <Row label="Retry">
                    <span className="text-muted">{a.retryPolicy.maxAttempts} attempts · backoff {a.retryPolicy.backoffSeconds}s ×{a.retryPolicy.backoffMultiplier}</span>
                  </Row>
                </div>
                <div className="mt-2 flex justify-end border-t border-border/70 pt-2">
                  <RoleActions role={a} onEdit={() => setEditing({ kind: "edit", role: a })} onDuplicate={() => setEditing({ kind: "create", from: a })} />
                </div>
              </Card>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <span className="w-16 shrink-0 pt-0.5 text-subtle">{label}</span>
      <div className="flex flex-wrap gap-1">{children}</div>
    </div>
  );
}

function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="relative mb-4 min-w-0 flex-1 sm:w-80 sm:flex-none">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} className="pl-8" />
    </div>
  );
}

function Skills() {
  const { data, isLoading, error, refetch } = useSkills();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<SkillEditMode | null>(null);
  const list = (data ?? []).filter((s) => !q.trim() || [s.name, s.description, ...s.triggers].some((x) => x.toLowerCase().includes(q.trim().toLowerCase())));
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (isLoading) return <Skeleton className="h-96" />;
  return (
    <div>
      <div className="flex items-start justify-between gap-3">
        <SearchBox value={q} onChange={setQ} placeholder="Search skills or triggers…" />
        <NewButton label="New skill" onClick={() => setEditing({ kind: "create" })} />
      </div>
      {editing && <SkillEditor mode={editing} onClose={() => setEditing(null)} />}
      <Card>
        {list.length ? (
          <div className="divide-y divide-border/70">
            {list.map((s) => (
              <div key={s.name}>
                <button type="button" onClick={() => setOpen(open === s.name ? null : s.name)} aria-expanded={open === s.name} className="flex w-full flex-col items-start gap-2 px-4 py-3 text-left md:flex-row md:gap-4 hover:bg-surface-2/40 cursor-pointer">
                  <div className="w-full shrink-0 md:w-56">
                    <div className="flex items-center gap-1.5 font-mono text-[12.5px] font-medium">{s.name} <SourceBadge source={s.source} /></div>
                    <div className="text-[10.5px] text-subtle">v{s.version} · {s.hash.slice(0, 8)}</div>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[12.5px] text-[#cdd6e4]">{s.description}</p>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {s.triggers.slice(0, 14).map((t) => <Chip key={t}>{t}</Chip>)}
                      {s.triggers.length > 14 && <span className="text-[10.5px] text-subtle">+{s.triggers.length - 14}</span>}
                    </div>
                  </div>
                  <div className="shrink-0 text-[11px] md:w-48 md:text-right text-muted">
                    {s.adapters.length > 0 && <div>adapters: {s.adapters.join(", ")}</div>}
                    {s.roles.length > 0 ? <div>roles: {s.roles.join(", ")}</div> : <div className="text-subtle">all roles</div>}
                    {s.files.length > 0 && <div>{s.files.length} bundled file(s)</div>}
                  </div>
                </button>
                {open === s.name && (
                  <div className="mx-4 mb-3">
                    <div className="mb-1.5 flex justify-end">
                      <SkillActions skill={s} onEdit={() => setEditing({ kind: "edit", skill: s })} onDuplicate={() => setEditing({ kind: "create", from: s })} />
                    </div>
                    <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-[#0a101b] p-3 font-mono text-[11px] text-muted">{s.body}</pre>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState compact icon={<BookOpen />} title={data?.length ? "No skills match" : "No skills installed"} />
        )}
      </Card>
    </div>
  );
}

function Lessons() {
  const { data, isLoading, error, refetch } = useLessons();
  const [filter, setFilter] = useState<"proposed" | "accepted" | "rejected" | "all">("proposed");
  const now = useNow(30_000);
  const review = useAction<{ id: string; status: string }>({
    fn: ({ id, status }) => api.post(`/api/lessons/${id}`, { status }),
    success: ({ status }) => (status === "accepted" ? "Lesson accepted - it will be reused in future prompts" : status === "rejected" ? "Lesson rejected" : "Lesson moved back to proposed"),
    invalidate: [["lessons"]],
  });
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  const list = (data ?? []).filter((l) => filter === "all" || l.status === filter);
  const count = (s: string) => (data ?? []).filter((l) => l.status === s).length;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Segmented
          ariaLabel="Lesson status"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "proposed", label: `Proposed ${count("proposed")}` },
            { value: "accepted", label: `Accepted ${count("accepted")}` },
            { value: "rejected", label: `Rejected ${count("rejected")}` },
            { value: "all", label: "All" },
          ]}
        />
        <p className="flex items-center gap-1.5 text-[12px] text-muted">
          <Info className="size-3.5 text-sky-300" /> Retrospectives propose lessons; only <strong className="text-emerald-300">accepted</strong> lessons are injected into future agent prompts.
        </p>
      </div>
      <Card>
        {isLoading ? (
          <div className="space-y-2 p-4">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-12" />)}</div>
        ) : list.length ? (
          <ul className="divide-y divide-border/70">
            {list.map((l) => (
              <li key={l.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3 sm:flex-nowrap">
                <div className="min-w-0 flex-1 basis-60">
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <Chip>{l.category}</Chip>
                    <StatusBadge status={l.status} />
                    <span className="text-subtle">{formatAgo(l.createdAt, now)}</span>
                    {l.projectId && <span className="font-mono text-subtle">{l.projectId}</span>}
                  </div>
                  <p className="mt-1 text-[13px] text-[#cdd6e4]">{l.text}</p>
                </div>
                <div className={cn("flex shrink-0 gap-1.5", review.isPending && "opacity-60")}>
                  {l.status !== "accepted" && (
                    <Button size="sm" variant="success" onClick={() => review.mutate({ id: l.id, status: "accepted" })} disabled={review.isPending}>
                      <Check /> Accept
                    </Button>
                  )}
                  {l.status !== "rejected" && (
                    <Button size="sm" variant="destructive-outline" onClick={() => review.mutate({ id: l.id, status: "rejected" })} disabled={review.isPending}>
                      <X /> Reject
                    </Button>
                  )}
                  {l.status !== "proposed" && (
                    <Button size="sm" variant="ghost" onClick={() => review.mutate({ id: l.id, status: "proposed" })} disabled={review.isPending} aria-label="Move back to proposed">
                      <Undo2 />
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState compact icon={<GraduationCap />} title={data?.length ? `No ${filter} lessons` : "No lessons yet"} description={data?.length ? undefined : "The retrospective agent proposes lessons when a project finishes."} />
        )}
      </Card>
    </div>
  );
}
