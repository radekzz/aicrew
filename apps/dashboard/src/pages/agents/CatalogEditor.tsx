import { useState, type ReactNode } from "react";
import { Copy, Pencil, Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { useAction, useCatalogMeta, useSkills } from "@/lib/queries";
import type { AgentDefinition, CatalogSource, Skill } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FieldHint, Input, Label, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function SourceBadge({ source }: { source?: CatalogSource }) {
  if (!source || source === "builtin") return <Badge tone="slate">built-in</Badge>;
  return source === "custom" ? <Badge tone="green">custom</Badge> : <Badge tone="amber">customized</Badge>;
}

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const csv = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** Toggle chips; for ordered lists the click order is the order (shown as 1., 2., ...). */
function ChipPicker({ options, value, onChange, ordered, ariaLabel }: { options: string[]; value: string[]; onChange: (v: string[]) => void; ordered?: boolean; ariaLabel: string }) {
  return (
    <div role="group" aria-label={ariaLabel} className="flex flex-wrap gap-1">
      {options.map((o) => {
        const i = value.indexOf(o);
        const on = i >= 0;
        return (
          <button
            key={o}
            type="button"
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== o) : [...value, o])}
            className={cn(
              "rounded border px-1.5 py-0.5 font-mono text-[11px] cursor-pointer",
              on ? "border-sky-500/60 bg-sky-500/15 text-sky-200" : "border-border-strong text-muted hover:text-foreground",
            )}
          >
            {ordered && on ? `${i + 1}. ` : ""}
            {o}
          </button>
        );
      })}
    </div>
  );
}

function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <FieldHint>{hint}</FieldHint>}
    </div>
  );
}

// ---------------------------------------------------------------------------- roles

export type RoleEditMode = { kind: "create"; from?: AgentDefinition } | { kind: "edit"; role: AgentDefinition };

export function RoleEditor({ mode, onClose }: { mode: RoleEditMode; onClose: () => void }) {
  const meta = useCatalogMeta();
  const skills = useSkills();
  const src = mode.kind === "edit" ? mode.role : mode.from;
  const [id, setId] = useState(mode.kind === "edit" ? mode.role.id : src ? `${src.id}-copy` : "");
  const [role, setRole] = useState(src?.role ?? "");
  const [category, setCategory] = useState<string>(src?.category ?? "custom");
  const [complexity, setComplexity] = useState<string>(src?.complexity ?? "standard");
  const [responsibilities, setResponsibilities] = useState((src?.responsibilities ?? []).join("\n"));
  const [roleSkills, setRoleSkills] = useState<string[]>(src?.skills ?? []);
  const [providers, setProviders] = useState<string[]>(src?.preferredProviders ?? []);
  const [caps, setCaps] = useState<string[]>(src?.requiredCapabilities ?? []);
  const [instructions, setInstructions] = useState(src?.instructions ?? "");
  const creating = mode.kind === "create";
  const save = useAction({
    fn: () => {
      // Fields without an editor (retry policy, limits, quality requirements...) are kept from the source role.
      const { source: _s, id: _i, ...rest } = (src ?? {}) as Partial<AgentDefinition>;
      const body = { ...rest, role, category, complexity, responsibilities: lines(responsibilities), skills: roleSkills, preferredProviders: providers, requiredCapabilities: caps, instructions };
      return creating ? api.post("/api/agents", { id, ...body }) : api.put(`/api/agents/${encodeURIComponent(id)}`, body);
    },
    success: creating ? `Role ${id} created` : mode.kind === "edit" && mode.role.source === "builtin" ? `Built-in role ${id} customized` : `Role ${id} saved`,
    invalidate: [["agents"]],
    onSuccess: onClose,
  });
  const idOk = ID_RE.test(id);
  const valid = idOk && role.trim() && instructions.trim();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        wide
        title={creating ? "New role" : `Edit role ${id}`}
        description={
          mode.kind === "edit" && mode.role.source === "builtin"
            ? "Saving creates a customized copy in your studio home; the built-in definition stays and can be restored with Reset."
            : "Stored in your studio home (catalog/agents), never in the repository. Running tasks keep the version they started with."
        }
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button onClick={() => save.mutate()} disabled={!valid || save.isPending}><Save /> Save</Button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Id" htmlFor="role-id" hint={creating ? (idOk || !id ? "lower-case letters, digits and dashes" : <span className="text-red-300">use lower-case letters, digits and dashes</span>) : "the id cannot change"}>
            <Input id="role-id" value={id} onChange={(e) => setId(e.target.value)} disabled={!creating} className="font-mono" />
          </Field>
          <Field label="Role name" htmlFor="role-name">
            <Input id="role-name" value={role} onChange={(e) => setRole(e.target.value)} placeholder="Lua Developer" />
          </Field>
          <Field label="Category">
            <Select ariaLabel="Category" value={category} onValueChange={setCategory} options={(meta.data?.categories ?? ["custom"]).map((c) => ({ value: c, label: c }))} />
          </Field>
          <Field label="Complexity" hint="complex roles are never routed to small local models">
            <Select ariaLabel="Complexity" value={complexity} onValueChange={setComplexity} options={["light", "standard", "complex"].map((c) => ({ value: c, label: c }))} />
          </Field>
        </div>
        <div className="mt-3 space-y-3">
          <Field label="Responsibilities" htmlFor="role-resp" hint="one per line">
            <Textarea id="role-resp" value={responsibilities} onChange={(e) => setResponsibilities(e.target.value)} rows={3} />
          </Field>
          <Field label="Skills" hint="always loaded for this role (others are selected automatically)">
            <ChipPicker ariaLabel="Skills" options={(skills.data ?? []).map((s) => s.name).sort()} value={roleSkills} onChange={setRoleSkills} />
          </Field>
          <Field label="Preferred providers" hint="click order = preference order; empty = the project's order">
            <ChipPicker ariaLabel="Preferred providers" ordered options={meta.data?.providers ?? []} value={providers} onChange={setProviders} />
          </Field>
          <Field label="Required worker capabilities" hint="tasks of this role only run on workers offering all of them">
            <ChipPicker ariaLabel="Required capabilities" options={meta.data?.capabilities ?? []} value={caps} onChange={setCaps} />
          </Field>
          <Field label="Instructions (Markdown system prompt)" htmlFor="role-instr" hint="the structured output each task type returns is fixed by the studio; this text only shapes how the role works">
            <Textarea id="role-instr" value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={12} className="font-mono text-[12px]" />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RoleActions({ role, onEdit, onDuplicate }: { role: AgentDefinition; onEdit: () => void; onDuplicate: () => void }) {
  const remove = useAction({
    fn: () => api.del(`/api/agents/${encodeURIComponent(role.id)}`),
    success: role.source === "overridden" ? `${role.id} reset to the built-in definition` : `Role ${role.id} deleted`,
    invalidate: [["agents"]],
  });
  const confirmText = role.source === "overridden" ? `Reset ${role.id} to the built-in definition? Your changes are removed.` : `Delete the custom role ${role.id}?`;
  return (
    <div className="flex gap-1">
      <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`Edit ${role.id}`}><Pencil /></Button>
      <Button size="sm" variant="ghost" onClick={onDuplicate} aria-label={`Duplicate ${role.id}`}><Copy /></Button>
      {role.source && role.source !== "builtin" && (
        <Button size="sm" variant="ghost" onClick={() => window.confirm(confirmText) && remove.mutate()} disabled={remove.isPending} aria-label={role.source === "overridden" ? `Reset ${role.id}` : `Delete ${role.id}`}>
          {role.source === "overridden" ? <RotateCcw /> : <Trash2 />}
        </Button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------- skills

export type SkillEditMode = { kind: "create"; from?: Skill } | { kind: "edit"; skill: Skill };

export function SkillEditor({ mode, onClose }: { mode: SkillEditMode; onClose: () => void }) {
  const meta = useCatalogMeta();
  const src = mode.kind === "edit" ? mode.skill : mode.from;
  const creating = mode.kind === "create";
  const [id, setId] = useState(mode.kind === "edit" ? mode.skill.name : src ? `${src.name}-copy` : "");
  const [description, setDescription] = useState(src?.description ?? "");
  const [version, setVersion] = useState(src?.version ?? "1");
  const [triggers, setTriggers] = useState((src?.triggers ?? []).join(", "));
  const [adapters, setAdapters] = useState<string[]>(src?.adapters ?? []);
  const [roles, setRoles] = useState((src?.roles ?? []).join(", "));
  const [body, setBody] = useState(src?.body ?? "");
  const save = useAction({
    fn: () => {
      const payload = { description, version, triggers: csv(triggers), adapters, roles: csv(roles), body };
      return creating ? api.post("/api/skills", { id, ...payload }) : api.put(`/api/skills/${encodeURIComponent(id)}`, payload);
    },
    success: creating ? `Skill ${id} created` : `Skill ${id} saved`,
    invalidate: [["skills"]],
    onSuccess: onClose,
  });
  const valid = ID_RE.test(id) && body.trim();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        wide
        title={creating ? "New skill" : `Edit skill ${id}`}
        description="Stored in your studio home (catalog/skills), never in the repository. A skill with a built-in name replaces the built-in until you reset it."
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button onClick={() => save.mutate()} disabled={!valid || save.isPending}><Save /> Save</Button>
          </>
        }
      >
        <div className="grid grid-cols-[1fr_88px] gap-3 sm:grid-cols-[1fr_120px]">
          <Field label="Name (id)" htmlFor="skill-id" hint={creating ? "lower-case letters, digits and dashes" : "the name cannot change"}>
            <Input id="skill-id" value={id} onChange={(e) => setId(e.target.value)} disabled={!creating} className="font-mono" />
          </Field>
          <Field label="Version" htmlFor="skill-version">
            <Input id="skill-version" value={version} onChange={(e) => setVersion(e.target.value)} />
          </Field>
        </div>
        <div className="mt-3 space-y-3">
          <Field label="Description" htmlFor="skill-desc">
            <Input id="skill-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <Field label="Triggers" htmlFor="skill-triggers" hint="comma separated keywords; a match in the project or task selects the skill">
            <Input id="skill-triggers" value={triggers} onChange={(e) => setTriggers(e.target.value)} placeholder="lua, love2d" />
          </Field>
          <Field label="Adapters" hint="always applied to projects using these adapters">
            <ChipPicker ariaLabel="Adapters" options={meta.data?.adapters ?? []} value={adapters} onChange={setAdapters} />
          </Field>
          <Field label="Roles" htmlFor="skill-roles" hint="comma separated role ids; empty = all roles">
            <Input id="skill-roles" value={roles} onChange={(e) => setRoles(e.target.value)} />
          </Field>
          <Field label="Instructions (Markdown)" htmlFor="skill-body">
            <Textarea id="skill-body" value={body} onChange={(e) => setBody(e.target.value)} rows={14} className="font-mono text-[12px]" />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function SkillActions({ skill, onEdit, onDuplicate }: { skill: Skill; onEdit: () => void; onDuplicate: () => void }) {
  const remove = useAction({
    fn: () => api.del(`/api/skills/${encodeURIComponent(skill.name)}`),
    success: skill.source === "overridden" ? `${skill.name} reset to the built-in skill` : `Skill ${skill.name} deleted`,
    invalidate: [["skills"]],
  });
  const confirmText = skill.source === "overridden" ? `Reset ${skill.name} to the built-in skill? Your changes are removed.` : `Delete the custom skill ${skill.name}?`;
  return (
    <div className="flex gap-1">
      <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`Edit ${skill.name}`}><Pencil /></Button>
      <Button size="sm" variant="ghost" onClick={onDuplicate} aria-label={`Duplicate ${skill.name}`}><Copy /></Button>
      {skill.source && skill.source !== "builtin" && (
        <Button size="sm" variant="ghost" onClick={() => window.confirm(confirmText) && remove.mutate()} disabled={remove.isPending} aria-label={skill.source === "overridden" ? `Reset ${skill.name}` : `Delete ${skill.name}`}>
          {skill.source === "overridden" ? <RotateCcw /> : <Trash2 />}
        </Button>
      )}
    </div>
  );
}

export function NewButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button size="sm" onClick={onClick}>
      <Plus /> {label}
    </Button>
  );
}
