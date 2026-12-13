import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ArrowDownToLine, Loader2 } from "lucide-react";
import { useExecutionLogs } from "@/lib/queries";
import { useLive } from "@/lib/live";
import type { LogEntry } from "@/lib/types";

const COLORS: Record<string, string> = {
  stderr: "\x1b[31m",
  tool: "\x1b[36m",
  system: "\x1b[2m",
  stdout: "",
};

function fmt(e: LogEntry): string {
  const t = new Date(e.ts);
  const ts = `\x1b[90m${t.toLocaleTimeString([], { hour12: false })}\x1b[0m`;
  const color = COLORS[e.stream] ?? "";
  const tag = e.stream === "stdout" ? "" : `${color}[${e.stream}]\x1b[0m `;
  const lines = e.text.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.map((l) => `${ts} ${tag}${color}${l}\x1b[0m`).join("\r\n") + "\r\n";
}

/** Streams the logs of one execution: initial fetch, then live `logs` events from the WebSocket. */
export default function LogTerminal({ executionId, running }: { executionId: string; running: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const lastId = useRef(0);
  const buffer = useRef<LogEntry[]>([]);
  const ready = useRef(false);
  const [lines, setLines] = useState(0);
  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  followRef.current = follow;
  const { data, isLoading, error } = useExecutionLogs(executionId);
  const { subscribeLogs } = useLive();

  useEffect(() => {
    const t = new Terminal({
      convertEol: false,
      disableStdin: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "none",
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 20_000,
      theme: {
        background: "#060a12",
        foreground: "#cfd8e6",
        cursor: "#060a12",
        selectionBackground: "#38bdf855",
        black: "#0b1220",
        red: "#f87171",
        green: "#34d399",
        yellow: "#fbbf24",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e2e8f0",
        brightBlack: "#5b6a83",
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current!);
    term.current = t;
    fit.current = f;
    try {
      f.fit();
    } catch {
      /* not visible yet */
    }
    const ro = new ResizeObserver(() => {
      try {
        f.fit();
      } catch {
        /* ignore */
      }
    });
    ro.observe(host.current!);
    const disp = t.onScroll(() => {
      const b = t.buffer.active;
      setFollow(b.viewportY >= b.baseY);
    });
    return () => {
      disp.dispose();
      ro.disconnect();
      t.dispose();
      term.current = null;
    };
  }, []);

  // Reset when switching executions.
  useEffect(() => {
    term.current?.reset();
    lastId.current = 0;
    buffer.current = [];
    ready.current = false;
    setLines(0);
    setFollow(true);
  }, [executionId]);

  const write = (entries: LogEntry[]) => {
    const t = term.current;
    if (!t || !entries.length) return;
    t.write(entries.map(fmt).join(""), () => {
      if (followRef.current) t.scrollToBottom();
    });
    setLines((n) => n + entries.length);
  };

  // Initial history.
  useEffect(() => {
    if (!data) return;
    if (ready.current) {
      // A refetch (after a WebSocket reconnect) replaces the view so no lines are lost or duplicated.
      term.current?.reset();
      setLines(0);
      buffer.current = [];
    }
    ready.current = true;
    write(data);
    lastId.current = data.length ? (data[data.length - 1].id ?? 0) : 0;
    // Flush live entries that arrived while the history was loading.
    const pending = buffer.current;
    buffer.current = [];
    write(pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  // Live tail.
  useEffect(() => {
    return subscribeLogs(executionId, (entries) => {
      if (!ready.current) buffer.current.push(...entries);
      else write(entries);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [executionId, subscribeLogs]);

  const empty = ready.current && lines === 0;

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-md border border-border bg-[#060a12]">
      <div className="flex h-6 shrink-0 items-center justify-between border-b border-border/60 px-2.5 font-mono text-[10px] text-subtle">
        <span>{running ? "live tail" : "recorded output"}</span>
        <span>{lines} lines{!follow && " · paused scroll"}</span>
      </div>
      <div ref={host} className="xterm-host min-h-0 w-full flex-1" aria-label="Execution log output" role="log" />
      {(isLoading || error || empty) && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 top-6 flex items-center justify-center text-xs text-muted">
          {isLoading ? (
            <span className="flex items-center gap-2"><Loader2 className="size-3.5 animate-spin" /> Loading logs…</span>
          ) : error ? (
            <span className="text-red-300">Could not load logs: {(error as Error).message}</span>
          ) : running ? (
            <span className="flex items-center gap-2"><Loader2 className="size-3.5 animate-spin" /> Waiting for output from the worker…</span>
          ) : (
            "This execution produced no log output."
          )}
        </div>
      )}
      {!follow && (
        <button
          type="button"
          onClick={() => {
            term.current?.scrollToBottom();
            setFollow(true);
          }}
          className="absolute bottom-3 right-4 inline-flex items-center gap-1 rounded-md border border-border-strong bg-surface-3 px-2 py-1 text-[11px] text-foreground shadow-lg cursor-pointer"
        >
          <ArrowDownToLine className="size-3" /> Follow output
        </button>
      )}
    </div>
  );
}
