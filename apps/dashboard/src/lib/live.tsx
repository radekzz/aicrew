import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { wsUrl } from "./api";
import type { LogEntry } from "./types";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline";

interface LiveEvent {
  kind: string;
  projectId?: string | null;
  payload: unknown;
}

type LogListener = (entries: LogEntry[]) => void;

interface LiveContextValue {
  state: ConnectionState;
  lastMessageAt: number | null;
  subscribeLogs: (executionId: string, l: LogListener) => () => void;
}

const LiveContext = createContext<LiveContextValue>({
  state: "connecting",
  lastMessageAt: null,
  subscribeLogs: () => () => undefined,
});

export function useLive(): LiveContextValue {
  return useContext(LiveContext);
}

/** Query keys affected by a change event; invalidations are batched and debounced. */
function keysFor(e: LiveEvent): QueryKey[] {
  const pid = e.projectId ?? null;
  const proj: QueryKey[] = pid ? [["project", pid], ["overview"]] : [["overview"]];
  switch (e.kind) {
    case "project":
      return [...proj, ["projects"]];
    case "task":
    case "gates":
    case "finding":
    case "artifact":
    case "criteria":
    case "input":
      return proj;
    case "execution":
      return [...proj, ["metrics"], ["providers"], ["executions"]];
    case "event":
      return pid ? [...proj, ["events", pid]] : [["overview"]];
    case "doc":
      return pid ? [...proj, ["docs", pid], ["report", pid]] : [];
    case "worker":
      return [["workers"], ["providers"], ["overview"]];
    case "provider":
      return [["providers"], ["workers"]];
    case "project-deleted":
      return [["overview"], ["projects"]];
    default:
      return [];
  }
}

export function LiveProvider({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const qc = useQueryClient();
  const [state, setState] = useState<ConnectionState>("connecting");
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);
  const logListeners = useRef(new Map<string, Set<LogListener>>());
  const pending = useRef(new Map<string, QueryKey>());
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let retry = 0;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleFlush = () => {
      if (flushTimer.current) return;
      flushTimer.current = setTimeout(() => {
        flushTimer.current = null;
        const keys = [...pending.current.values()];
        pending.current.clear();
        for (const k of keys) void qc.invalidateQueries({ queryKey: k });
      }, 400);
    };

    const connect = () => {
      setState(retry === 0 ? "connecting" : "reconnecting");
      ws = new WebSocket(wsUrl());
      ws.onopen = () => {
        const wasReconnect = retry > 0;
        retry = 0;
        setState("connected");
        // Anything may have changed while disconnected.
        if (wasReconnect) void qc.invalidateQueries();
      };
      ws.onmessage = (msg) => {
        setLastMessageAt(Date.now());
        let data: { type: string; events?: LiveEvent[] };
        try {
          data = JSON.parse(String(msg.data));
        } catch {
          return;
        }
        if (data.type !== "batch" || !data.events) return;
        for (const e of data.events) {
          if (e.kind === "logs") {
            const p = e.payload as { executionId: string; entries: LogEntry[] };
            logListeners.current.get(p.executionId)?.forEach((l) => l(p.entries));
            continue;
          }
          if (e.kind === "project-deleted" && e.projectId) qc.removeQueries({ queryKey: ["project", e.projectId] });
          for (const k of keysFor(e)) pending.current.set(JSON.stringify(k), k);
        }
        if (pending.current.size) scheduleFlush();
      };
      ws.onclose = () => {
        if (closed) return;
        retry++;
        setState("reconnecting");
        const delay = Math.min(15_000, 500 * 2 ** Math.min(retry, 5)) + Math.random() * 300;
        reconnectTimer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws?.close();
    };
    connect();

    const onOnline = () => {
      if (ws && ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        connect();
      }
    };
    window.addEventListener("online", onOnline);
    return () => {
      closed = true;
      window.removeEventListener("online", onOnline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [enabled, qc]);

  const subscribeLogs = useCallback((executionId: string, l: LogListener) => {
    const map = logListeners.current;
    if (!map.has(executionId)) map.set(executionId, new Set());
    map.get(executionId)!.add(l);
    return () => {
      map.get(executionId)?.delete(l);
    };
  }, []);

  const value = useMemo(() => ({ state, lastMessageAt, subscribeLogs }), [state, lastMessageAt, subscribeLogs]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
