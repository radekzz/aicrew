import { useState, type FormEvent } from "react";
import { KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { checkToken, setToken } from "@/lib/api";
import { Logo } from "@/components/layout/Logo";

export function LoginScreen() {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = value.trim();
    if (!t) return;
    setBusy(true);
    setError(null);
    try {
      if (await checkToken(t)) setToken(t);
      else setError("The control plane rejected this token.");
    } catch {
      setError("Cannot reach the control plane. Is `pnpm studio:start` running?");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid-bg flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <Logo className="size-9" />
          <div>
            <div className="text-lg font-semibold tracking-tight">AICrew Studio</div>
            <div className="text-xs text-muted">Autonomous multi-agent development</div>
          </div>
        </div>
        <form onSubmit={submit} className="rounded-xl border border-border-strong bg-surface p-6 shadow-2xl shadow-black/50">
          <div className="mb-4 flex items-center gap-2 text-sm font-semibold">
            <KeyRound className="size-4 text-sky-400" /> Sign in with the admin token
          </div>
          <Label htmlFor="token">Admin token</Label>
          <Input id="token" type="password" autoFocus autoComplete="current-password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Paste the adminToken" className="font-mono" />
          {error && <p className="mt-2 text-xs text-red-300" role="alert">{error}</p>}
          <Button type="submit" className="mt-4 w-full" disabled={busy || !value.trim()}>
            {busy ? <Loader2 className="animate-spin" /> : <ShieldCheck />} Connect
          </Button>
          <div className="mt-5 space-y-1.5 border-t border-border pt-4 text-xs leading-relaxed text-muted">
            <p>
              The token is stored in <code className="kbd">~/.aicrew/config.json</code> as <code className="kbd">adminToken</code> and is printed by{" "}
              <code className="kbd">pnpm studio:start</code>.
            </p>
            <p>Opening the dashboard link printed by the CLI (with <code className="kbd">#token=…</code>) signs you in automatically.</p>
          </div>
        </form>
      </div>
    </div>
  );
}
