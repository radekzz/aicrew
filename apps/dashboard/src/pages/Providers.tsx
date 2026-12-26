import { Check, Clock, Cpu, Info, Minus, X } from "lucide-react";
import { useProviders } from "@/lib/queries";
import { KNOWN_PROVIDERS, type ProviderStatus } from "@/lib/types";
import { cn, formatAgo, formatDuration, formatNumber, pct, useNow } from "@/lib/utils";
import { ConnectHintsCard, ProviderSettingsCard, RedetectButton } from "./providers/ProviderSettingsCard";
import { Card, CardHeader } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/misc";
import { Tooltip } from "@/components/ui/tooltip";
import { PageHeader } from "@/components/shared/PageHeader";

export default function ProvidersPage() {
  const { data, isLoading, error, refetch } = useProviders();
  const now = useNow(1000);
  if (error) return <div className="p-6"><ErrorState error={error} onRetry={() => void refetch()} /></div>;

  const providerIds = [...new Set([...KNOWN_PROVIDERS, ...(data?.workers ?? []).flatMap((w) => w.providers.map((p) => p.id)), ...(data?.stats ?? []).map((s) => s.provider)])];
  const activeCooldowns = (data?.cooldowns ?? []).filter((c) => c.cooldownUntil > now);
  const pastCooldowns = (data?.cooldowns ?? []).filter((c) => c.cooldownUntil <= now);

  return (
    <div className="mx-auto max-w-[1600px] space-y-4 p-4 sm:p-6">
      <PageHeader title="Providers" icon={<Cpu />} description="AI coding CLIs detected automatically on each worker (at start, every few minutes and on Re-detect). Routing follows each project's preference order and falls back automatically on rate limits or failures." />

      <div className="flex gap-2.5 rounded-lg border border-sky-500/25 bg-sky-500/6 px-4 py-3 text-[12.5px] text-sky-100/90">
        <Info className="mt-0.5 size-4 shrink-0 text-sky-300" />
        <p>
          Remaining subscription quota is <strong>not exposed</strong> by the provider CLIs, so the studio does not show or estimate it. What you see here is measured: availability reported by workers, rate-limit cooldowns observed when a provider refused work, and execution statistics with token counts exactly as the providers reported them.
        </p>
      </div>

      <Card>
        <CardHeader title="Availability matrix" description="Worker × provider: installed, signed in and available, as detected by each worker" actions={data?.workers.length ? <RedetectButton /> : undefined} />
        {isLoading ? (
          <div className="p-4"><Skeleton className="h-32" /></div>
        ) : data?.workers.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead className="text-[10.5px] uppercase tracking-wide text-subtle">
                <tr className="border-b border-border">
                  <th className="px-4 py-2 text-left font-medium">Worker</th>
                  {providerIds.map((p) => (
                    <th key={p} className="px-2 py-2 text-center font-mono font-medium normal-case">{p}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.workers.map((w) => (
                  <tr key={w.workerId} className="border-b border-border/60 last:border-0">
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12px]">{w.workerId}</span>
                        <StatusBadge status={w.status} />
                        {w.status !== "offline" && <RedetectButton workerId={w.workerId} size="xs" />}
                      </div>
                      <DetectionSummary providers={w.providers} now={now} />
                    </td>
                    {providerIds.map((pid) => {
                      const p = w.providers.find((x) => x.id === pid);
                      const cd = data.cooldowns.find((c) => c.workerId === w.workerId && c.providerId === pid && c.cooldownUntil > now);
                      return (
                        <td key={pid} className="px-2 py-2 text-center">
                          <ProviderCell p={p} cooldownMs={cd ? cd.cooldownUntil - now : null} workerOffline={w.status === "offline"} />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex flex-wrap gap-4 border-t border-border px-4 py-2 text-[10.5px] text-subtle">
              <span className="flex items-center gap-1"><Check className="size-3 text-emerald-400" /> available</span>
              <span className="flex items-center gap-1"><Clock className="size-3 text-amber-400" /> rate-limit cooldown</span>
              <span className="flex items-center gap-1"><X className="size-3 text-red-400" /> installed but unavailable</span>
              <span className="flex items-center gap-1"><Minus className="size-3 text-slate-500" /> not installed / not reported</span>
            </div>
          </div>
        ) : (
          <EmptyState compact icon={<Cpu />} title="No workers registered" description="Provider availability is detected by workers when they start." />
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ConnectHintsCard />
        <ProviderSettingsCard />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_420px]">
        <Card>
          <CardHeader title="Provider statistics" description="All executions routed to each provider" />
          {data?.stats.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-[12.5px]">
                <thead className="text-[10.5px] uppercase tracking-wide text-subtle">
                  <tr className="border-b border-border">
                    <th className="px-4 py-2 text-left font-medium">Provider</th>
                    <th className="px-2 py-2 text-right font-medium">Executions</th>
                    <th className="px-2 py-2 text-left font-medium">Success</th>
                    <th className="px-2 py-2 text-right font-medium">Failed</th>
                    <th className="px-2 py-2 text-right font-medium">Avg duration</th>
                    <th className="px-2 py-2 text-right font-medium">Input tokens</th>
                    <th className="px-4 py-2 text-right font-medium">Output tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stats.map((s) => {
                    const rate = pct(s.succeeded ?? 0, (s.succeeded ?? 0) + (s.failed ?? 0));
                    return (
                      <tr key={s.provider} className="border-b border-border/60 last:border-0">
                        <td className="px-4 py-2 font-mono">{s.provider}</td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums">{s.total}</td>
                        <td className="px-2 py-2">
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-3">
                              <div className={cn("h-full rounded-full", rate === null ? "" : rate >= 80 ? "bg-emerald-400" : rate >= 50 ? "bg-amber-400" : "bg-red-400")} style={{ width: `${rate ?? 0}%` }} />
                            </div>
                            <span className="font-mono text-[11px] tabular-nums">{rate === null ? "–" : `${rate}%`}</span>
                          </div>
                        </td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums">{s.failed ?? 0}</td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums">{formatDuration(s.avgDurationMs)}</td>
                        <td className="px-2 py-2 text-right font-mono tabular-nums">{s.inputTokens === null ? <span className="text-subtle">not reported</span> : formatNumber(s.inputTokens)}</td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">{s.outputTokens === null ? <span className="text-subtle">not reported</span> : formatNumber(s.outputTokens)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState compact title="No provider executions yet" description="Statistics appear after the first agent execution." />
          )}
        </Card>

        <Card>
          <CardHeader title="Rate-limit cooldowns" icon={<Clock />} description="Set when a provider refuses work; routing skips it until it expires" />
          {activeCooldowns.length || pastCooldowns.length ? (
            <ul className="divide-y divide-border/60">
              {[...activeCooldowns, ...pastCooldowns.slice(0, 10)].map((c) => {
                const active = c.cooldownUntil > now;
                return (
                  <li key={`${c.workerId}:${c.providerId}`} className="px-4 py-2">
                    <div className="flex items-center gap-2 text-[12.5px]">
                      <span className="font-mono">{c.providerId}</span>
                      <span className="text-subtle">on</span>
                      <span className="font-mono text-muted">{c.workerId}</span>
                      <span className={cn("ml-auto font-mono text-[11px] tabular-nums", active ? "text-amber-300" : "text-subtle")}>
                        {active ? `${formatDuration(c.cooldownUntil - now)} left` : "expired"}
                      </span>
                    </div>
                    {(c.lastFailureClass || c.lastError) && (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-muted">
                        {c.lastFailureClass && <span className="font-mono text-amber-300/80">{c.lastFailureClass}: </span>}
                        {c.lastError}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState compact icon={<Clock />} title="No cooldowns" description="No provider has been rate limited." />
          )}
        </Card>
      </div>
    </div>
  );
}

function DetectionSummary({ providers, now }: { providers: ProviderStatus[]; now: number }) {
  const checked = Math.max(0, ...providers.map((p) => p.checkedAt ?? 0));
  const installed = providers.filter((p) => p.installed).length;
  const signedIn = providers.filter((p) => p.authenticated === "yes").length;
  const available = providers.filter((p) => p.available).length;
  return (
    <div className="mt-0.5 text-[10.5px] text-subtle">
      {installed} installed · {signedIn} signed in · <span className={available ? "text-emerald-300/80" : "text-amber-300/90"}>{available} available</span>
      {" · "}
      {checked ? `detected ${formatAgo(checked, now)}` : "detection time not reported"}
    </div>
  );
}

function ProviderCell({ p, cooldownMs, workerOffline }: { p: ProviderStatus | undefined; cooldownMs: number | null; workerOffline: boolean }) {
  if (!p) return <Minus className="mx-auto size-3.5 text-slate-600" aria-label="not reported" />;
  const tip = [
    `installed: ${p.installed ? "yes" : "no"}`,
    `authenticated: ${p.authenticated}`,
    p.version ? `version: ${p.version}` : null,
    p.reason ? `reason: ${p.reason}` : null,
    p.models?.length ? `models: ${p.models.slice(0, 6).join(", ")}` : null,
    workerOffline ? "worker offline" : null,
  ]
    .filter(Boolean)
    .join("\n");
  let node;
  if (cooldownMs !== null)
    node = (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-300">
        <Clock className="size-3.5" />
        {formatDuration(cooldownMs)}
      </span>
    );
  else if (p.available) node = <Check className={cn("mx-auto size-4", workerOffline ? "text-emerald-400/40" : "text-emerald-400")} aria-label="available" />;
  else if (p.installed) node = <X className="mx-auto size-4 text-red-400" aria-label="unavailable" />;
  else node = <Minus className="mx-auto size-3.5 text-slate-500" aria-label="not installed" />;
  return (
    <Tooltip content={<pre className="whitespace-pre-wrap font-sans">{tip}</pre>}>
      <span className="inline-flex cursor-default flex-col items-center">
        {node}
        {!p.available && p.reason && cooldownMs === null && <span className="mt-0.5 max-w-32 truncate text-[10px] text-subtle">{p.reason}</span>}
      </span>
    </Tooltip>
  );
}
