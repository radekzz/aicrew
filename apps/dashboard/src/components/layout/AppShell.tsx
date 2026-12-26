import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate, useSearchParams } from "react-router";
import { Dialog as D } from "radix-ui";
import { Activity, AlertTriangle, Bot, Cpu, FolderKanban, LogOut, Menu, PlugZap, Plus, Search, Server, Sparkles, Wifi, WifiOff, X } from "lucide-react";
import { useOverview, useProviders } from "@/lib/queries";
import { useLive } from "@/lib/live";
import { setToken } from "@/lib/api";
import { cn, formatAgo, useNow } from "@/lib/utils";
import { TONE_CLASSES, toneOf } from "@/lib/status";
import { Button } from "../ui/button";
import { Tooltip } from "../ui/tooltip";
import { Logo } from "./Logo";

const NewProjectWizard = lazy(() => import("@/features/wizard/NewProjectWizard"));

const NAV = [
  { to: "/", label: "Projects", icon: FolderKanban, end: true },
  { to: "/workers", label: "Workers", icon: Server },
  { to: "/providers", label: "Providers", icon: Cpu },
  { to: "/agents", label: "Agents & skills", icon: Bot },
  { to: "/mcp", label: "MCP servers", icon: PlugZap },
  { to: "/system", label: "System", icon: Activity },
];

export function useOpenWizard() {
  const [params, setParams] = useSearchParams();
  return () => {
    const p = new URLSearchParams(params);
    p.set("new", "1");
    setParams(p);
  };
}

export function AppShell({ children }: { children: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const wizardOpen = params.get("new") === "1";
  const closeWizard = () => {
    const p = new URLSearchParams(params);
    p.delete("new");
    setParams(p);
  };
  return (
    <div className="flex h-full min-h-0">
      <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-[#080d17] lg:flex xl:w-56" aria-label="Main navigation">
        <SidebarContent />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <NoProviderBanner />
        <main className="min-h-0 flex-1 overflow-y-auto">{children}</main>
      </div>
      {wizardOpen && (
        <Suspense fallback={null}>
          <NewProjectWizard open onOpenChange={(o) => !o && closeWizard()} />
        </Suspense>
      )}
    </div>
  );
}

/** First-run hint: shown while no online worker reports an available AI provider. */
function NoProviderBanner() {
  const { data } = useProviders();
  const location = useLocation();
  if (!data) return null;
  const online = data.workers.filter((w) => w.status !== "offline");
  if (online.some((w) => w.providers.some((p) => p.available))) return null;
  const onProviders = location.pathname.startsWith("/providers");
  return (
    <div role="status" className="flex flex-wrap items-center gap-2.5 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-[12.5px] text-amber-100">
      <AlertTriangle className="size-4 shrink-0 text-amber-300" />
      <span className="min-w-0 flex-1 basis-60">
        {online.length === 0
          ? "No worker is connected yet. Start a worker (pnpm worker:start) on a machine with an AI coding CLI."
          : "No AI provider is available on any worker. Install and sign in to Claude Code, Codex, OpenCode or Ollama on a worker machine; it is detected automatically."}
      </span>
      {!onProviders && (
        <Link to="/providers" className="shrink-0 font-medium text-amber-200 underline underline-offset-2 hover:text-amber-100">
          Connect your providers
        </Link>
      )}
    </div>
  );
}

/** Below the `lg` breakpoint the navigation is a drawer behind the menu button. */
function MobileNav() {
  const location = useLocation();
  // The drawer belongs to the page it was opened on, so any navigation closes it.
  const [openAt, setOpenAt] = useState<string | null>(null);
  return (
    <D.Root open={openAt === location.key} onOpenChange={(o) => setOpenAt(o ? location.key : null)}>
      <D.Trigger asChild>
        <Button size="icon" variant="ghost" className="-ml-1 shrink-0 lg:hidden" aria-label="Open menu">
          <Menu className="size-5!" />
        </Button>
      </D.Trigger>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/60 lg:hidden" />
        <D.Content
          aria-describedby={undefined}
          onClick={(e) => (e.target as HTMLElement).closest("a") && setOpenAt(null)}
          className="fixed inset-y-0 left-0 z-50 flex w-[min(18rem,85vw)] flex-col border-r border-border-strong bg-[#080d17] shadow-2xl shadow-black/60 focus:outline-none lg:hidden"
        >
          <D.Title className="sr-only">Main navigation</D.Title>
          <SidebarContent />
          <D.Close asChild>
            <Button size="icon" variant="ghost" className="absolute right-1 top-1" aria-label="Close menu">
              <X />
            </Button>
          </D.Close>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

function SidebarContent() {
  const { data } = useOverview();
  const location = useLocation();
  const projects = data?.projects ?? [];
  const onlineWorkers = (data?.workers ?? []).filter((w) => w.status === "online").length;
  return (
    <>
      <Link to="/" className="flex h-12 shrink-0 items-center gap-2.5 border-b border-border px-4">
        <Logo />
        <div className="leading-tight">
          <div className="text-[13px] font-semibold tracking-tight">AICrew Studio</div>
          <div className="text-[10px] uppercase tracking-[0.12em] text-subtle">mission control</div>
        </div>
      </Link>
      <nav className="space-y-0.5 p-2">
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            end={n.end}
            className={({ isActive }) =>
              cn(
                "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium transition-colors pointer-coarse:h-11",
                isActive ? "bg-sky-500/10 text-sky-200 shadow-[inset_2px_0_0_0_#38bdf8]" : "text-muted hover:bg-surface-2 hover:text-foreground",
              )
            }
          >
            <n.icon className="size-4" />
            <span className="flex-1">{n.label}</span>
            {n.to === "/workers" && data && <span className={cn("font-mono text-[10px]", onlineWorkers ? "text-emerald-300" : "text-subtle")}>{onlineWorkers}</span>}
          </NavLink>
        ))}
      </nav>
      <div className="mt-2 flex items-center justify-between px-4 text-[10px] font-semibold uppercase tracking-[0.1em] text-subtle">
        Projects
        <span className="font-mono">{projects.length}</span>
      </div>
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
        {projects.length === 0 && <p className="px-2.5 py-1 text-[11px] text-subtle">No projects yet</p>}
        {projects.map((p) => {
          const active = location.pathname.startsWith(`/projects/${p.id}`);
          return (
            <Link
              key={p.id}
              to={`/projects/${p.id}`}
              className={cn("flex h-7 items-center gap-2 rounded-md px-2.5 text-xs transition-colors pointer-coarse:h-10", active ? "bg-surface-3 text-foreground" : "text-muted hover:bg-surface-2 hover:text-foreground")}
            >
              <span className={cn("size-1.5 shrink-0 rounded-full", TONE_CLASSES[toneOf(p.status)].dot, p.status === "running" && "animate-pulse-soft")} />
              <span className="truncate">{p.name}</span>
            </Link>
          );
        })}
      </div>
      <div className="border-t border-border p-2">
        <button
          type="button"
          onClick={() => setToken(null)}
          className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-xs pointer-coarse:h-11 text-muted hover:bg-surface-2 hover:text-foreground cursor-pointer"
        >
          <LogOut className="size-3.5" /> Sign out
        </button>
      </div>
    </>
  );
}

function TopBar() {
  const openWizard = useOpenWizard();
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-[#080d17]/80 px-3 backdrop-blur sm:gap-3 sm:px-4">
      <MobileNav />
      <ProjectSearch />
      <div className="hidden flex-1 lg:block" />
      <ConnectionIndicator />
      <Button size="sm" className="shrink-0" onClick={openWizard} aria-label="New project">
        <Plus /> <span className="hidden sm:inline">New project</span>
      </Button>
    </header>
  );
}

function ConnectionIndicator() {
  const { state, lastMessageAt } = useLive();
  const now = useNow(5000);
  const map = {
    connected: { label: "Live", cls: "text-emerald-300 border-emerald-500/30 bg-emerald-500/10", icon: Wifi, dot: "bg-emerald-400" },
    connecting: { label: "Connecting", cls: "text-sky-300 border-sky-500/30 bg-sky-500/10", icon: Wifi, dot: "bg-sky-400 animate-pulse-soft" },
    reconnecting: { label: "Reconnecting", cls: "text-amber-300 border-amber-500/30 bg-amber-500/10", icon: WifiOff, dot: "bg-amber-400 animate-pulse-soft" },
    offline: { label: "Offline", cls: "text-red-300 border-red-500/30 bg-red-500/10", icon: WifiOff, dot: "bg-red-400" },
  }[state];
  return (
    <Tooltip content={`WebSocket ${state}${lastMessageAt ? ` · last update ${formatAgo(lastMessageAt, now)}` : ""}`}>
      <div role="status" aria-live="polite" className={cn("flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium", map.cls)}>
        <span className={cn("size-1.5 rounded-full", map.dot)} />
        <map.icon className="size-3.5" />
        <span className="max-sm:sr-only">{map.label}</span>
      </div>
    </Tooltip>
  );
}

function ProjectSearch() {
  const { data } = useOverview();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return (data?.projects ?? [])
      .filter((p) => [p.name, p.description ?? "", p.assignment, p.slug, p.phase, p.status].some((f) => f.toLowerCase().includes(s)))
      .slice(0, 8);
  }, [q, data]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (id: string) => {
    navigate(`/projects/${id}`);
    setQ("");
    setOpen(false);
    inputRef.current?.blur();
  };

  return (
    <div className="relative min-w-0 flex-1 lg:w-80 lg:flex-none">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle" />
      <input
        ref={inputRef}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(a + 1, results.length - 1)));
          if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(a - 1, 0)));
          if (e.key === "Enter" && results[active]) go(results[active].id);
          if (e.key === "Escape") (setQ(""), inputRef.current?.blur());
        }}
        placeholder="Search projects…"
        aria-label="Search projects"
        role="combobox"
        aria-expanded={open && q.length > 0}
        aria-controls="project-search-results"
        className="h-8 w-full rounded-md border border-border bg-surface-2/70 pl-8 pr-2 text-[13px] pointer-coarse:h-9 lg:pr-12 placeholder:text-subtle focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
      />
      <span className="kbd pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 lg:block">⌘K</span>
      {open && q.trim() && (
        <div id="project-search-results" role="listbox" className="absolute left-0 right-0 top-full z-40 mt-1 overflow-hidden rounded-md border border-border-strong bg-[#0f1726] shadow-xl shadow-black/50">
          {results.length === 0 ? (
            <div className="px-3 py-2.5 text-xs text-muted">No project matches “{q}”</div>
          ) : (
            results.map((p, i) => (
              <button
                key={p.id}
                role="option"
                aria-selected={i === active}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => go(p.id)}
                onMouseEnter={() => setActive(i)}
                className={cn("flex w-full items-center gap-2.5 px-3 py-2 text-left cursor-pointer", i === active && "bg-surface-3")}
              >
                <Sparkles className="size-3.5 text-subtle" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">{p.name}</div>
                  <div className="truncate text-[11px] text-muted">{p.description}</div>
                </div>
                <span className={cn("text-[10px] uppercase", TONE_CLASSES[toneOf(p.status)].text)}>{p.status}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
