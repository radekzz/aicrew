import { useState, type KeyboardEvent } from "react";
import { Plus, X } from "lucide-react";
import { Input } from "../ui/input";
import { Button } from "../ui/button";

/** Free-form tag input: Enter or comma adds a value, suggestions add with one click. */
export function TagInput({ value, onChange, placeholder, suggestions = [], id }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; suggestions?: string[]; id?: string }) {
  const [draft, setDraft] = useState("");
  const add = (raw: string) => {
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !value.includes(s));
    if (items.length) onChange([...value, ...items]);
    setDraft("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      add(draft);
    } else if (e.key === "Backspace" && !draft && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  const remaining = suggestions.filter((s) => !value.includes(s));
  return (
    <div>
      <div className="flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-border-strong bg-[#0a101b] px-1.5 py-1 focus-within:border-sky-500/70 focus-within:ring-2 focus-within:ring-sky-500/20">
        {value.map((v) => (
          <span key={v} className="inline-flex h-6 items-center gap-1 rounded bg-surface-3 pl-2 pr-1 text-xs">
            {v}
            <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))} className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-foreground cursor-pointer">
              <X className="size-3" />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          onBlur={() => draft.trim() && add(draft)}
          placeholder={value.length ? "" : placeholder}
          className="h-6 min-w-32 flex-1 bg-transparent px-1 text-[13px] placeholder:text-subtle focus:outline-none"
        />
      </div>
      {remaining.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {remaining.map((s) => (
            <button key={s} type="button" onClick={() => onChange([...value, s])} className="inline-flex h-5 items-center gap-0.5 rounded border border-dashed border-border-strong px-1.5 text-[11px] text-muted hover:border-sky-500/50 hover:text-sky-300 cursor-pointer">
              <Plus className="size-2.5" />
              {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Ordered list of free-text lines (acceptance criteria). */
export function LineListInput({ value, onChange, placeholder, addLabel = "Add" }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; addLabel?: string }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const t = draft.trim();
    if (!t) return;
    onChange([...value, t]);
    setDraft("");
  };
  return (
    <div className="space-y-1.5">
      {value.map((v, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-6 shrink-0 text-right font-mono text-[11px] text-subtle">{i + 1}.</span>
          <Input value={v} aria-label={`Item ${i + 1}`} onChange={(e) => onChange(value.map((x, j) => (j === i ? e.target.value : x)))} />
          <Button variant="ghost" size="icon-sm" aria-label={`Remove item ${i + 1}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <X />
          </Button>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <span className="w-6 shrink-0" />
        <Input
          value={draft}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button variant="secondary" size="sm" onClick={add} disabled={!draft.trim()}>
          <Plus /> {addLabel}
        </Button>
      </div>
    </div>
  );
}
