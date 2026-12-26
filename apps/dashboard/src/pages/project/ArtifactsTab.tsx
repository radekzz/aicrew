import { useMemo, useState } from "react";
import { Download, ExternalLink, FileArchive, FileCode2, FileText, FolderTree, Globe, Image as ImageIcon, Loader2, ScrollText } from "lucide-react";
import { toast } from "sonner";
import type { ProjectBundle } from "@/lib/types";
import { artifactUrl, downloadAuthenticated } from "@/lib/api";
import { useDoc, useReport } from "@/lib/queries";
import { cn, errorMessage, formatAgo, formatBytes, formatDateTime, useNow } from "@/lib/utils";
import { Card, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/badge";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/misc";
import { ScreenshotGallery } from "@/components/shared/Screenshots";
import { Markdown } from "@/features/lazy";

export function ArtifactsTab({ data }: { data: ProjectBundle }) {
  const p = data.project;
  const [exporting, setExporting] = useState(false);
  const now = useNow(30_000);
  const nonShots = data.artifacts.filter((a) => a.kind !== "screenshot");
  const previewCmd = p.commands?.preview;
  const previewUrl = p.commands?.previewUrl;

  const doExport = async () => {
    setExporting(true);
    try {
      await downloadAuthenticated(`/api/projects/${p.id}/export`, `${p.slug}-export.json`);
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader title="Application preview" icon={<Globe />} />
          <div className="p-4 text-[12.5px]">
            {previewCmd || previewUrl ? (
              <div className="space-y-2">
                {previewCmd && (
                  <div className="flex items-center gap-2">
                    <span className="w-20 shrink-0 text-muted sm:w-24">Command</span>
                    <code className="min-w-0 break-all rounded border border-border bg-[#0a101b] px-2 py-0.5 font-mono text-[11.5px]">{previewCmd}</code>
                  </div>
                )}
                {previewUrl && (
                  <div className="flex items-center gap-2">
                    <span className="w-20 shrink-0 text-muted sm:w-24">URL</span>
                    <a href={previewUrl} target="_blank" rel="noreferrer noopener" className="inline-flex min-w-0 items-center gap-1 break-all font-mono text-[11.5px] text-sky-300 hover:underline">
                      {previewUrl} <ExternalLink className="size-3" />
                    </a>
                  </div>
                )}
                <p className="text-[11.5px] text-subtle">The preview runs on the project's home worker{p.homeWorkerId ? ` (${p.homeWorkerId})` : ""}; the URL is reachable only from networks that can reach that worker.</p>
              </div>
            ) : (
              <p className="text-muted">No preview command defined yet. The architect defines build / preview commands for the selected stack; you can also set them when creating the project.</p>
            )}
          </div>
        </Card>
        <Card>
          <CardHeader title="Export" icon={<FileArchive />} />
          <div className="space-y-3 p-4 text-[12.5px] text-muted">
            <p>Download the full project record: tasks, executions, gate results, findings, criteria, artifacts index, events, audit log and memory documents.</p>
            <Button onClick={doExport} disabled={exporting}>
              {exporting ? <Loader2 className="animate-spin" /> : <Download />} Export JSON
            </Button>
          </div>
        </Card>
      </div>

      <Card>
        <CardHeader title="Screenshots" icon={<ImageIcon />} description="Web, mobile simulator and game screenshots captured by workers" actions={<span className="font-mono text-[11px] text-subtle">{data.artifacts.filter((a) => a.kind === "screenshot").length}</span>} />
        <div className="p-4">
          <ScreenshotGallery artifacts={data.artifacts} />
        </div>
      </Card>

      <Card>
        <CardHeader title="Artifacts" icon={<FileCode2 />} description="Reports, builds, logs and recordings" actions={<span className="font-mono text-[11px] text-subtle">{nonShots.length}</span>} />
        {nonShots.length ? (
          <div className="overflow-x-auto">
            <table className="stack-table w-full text-[12.5px]">
              <thead className="text-[10.5px] uppercase tracking-wide text-subtle">
                <tr className="border-b border-border">
                  <th className="px-4 py-1.5 text-left font-medium">Name</th>
                  <th className="px-2 py-1.5 text-left font-medium">Kind</th>
                  <th className="px-2 py-1.5 text-right font-medium">Size</th>
                  <th className="px-2 py-1.5 text-left font-medium">Created</th>
                  <th className="px-4 py-1.5 text-left font-medium">Location</th>
                </tr>
              </thead>
              <tbody>
                {nonShots.map((a) => (
                  <tr key={a.id} className="border-b border-border/60 last:border-0">
                    <td className="stack-main break-all px-4 py-2 font-medium">{a.name}</td>
                    <td className="px-2 py-2"><Chip>{a.kind}</Chip></td>
                    <td className="px-2 py-2 text-right font-mono text-[11px]">{formatBytes(a.sizeBytes)}</td>
                    <td className="px-2 py-2 text-[11.5px] text-muted">{formatAgo(a.createdAt, now)}</td>
                    <td className="px-4 py-2">
                      {a.storedPath ? (
                        <a href={artifactUrl(a.id)} download={a.name} className="inline-flex items-center gap-1 text-[12px] text-sky-300 hover:underline">
                          <Download className="size-3" /> Download
                        </a>
                      ) : (
                        <span className="text-[11.5px] text-muted">
                          stored on worker <span className="font-mono">{a.workerId ?? "?"}</span>: <span className="break-all font-mono text-subtle">{a.workerPath}</span>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState compact icon={<FileCode2 />} title="No artifacts yet" description="Build outputs, reports and recordings appear as workers upload them." />
        )}
      </Card>

      <ReportCard projectId={p.id} status={p.status} available={data.docs.some((d) => d.path === "final-report.md" || d.path === "blocker-report.md")} />

      <DocsBrowser data={data} />
    </div>
  );
}

function ReportCard({ projectId, status, available }: { projectId: string; status: string; available: boolean }) {
  const { data, isLoading: loading, error, refetch, fetchStatus } = useReport(projectId, available);
  const isLoading = loading && fetchStatus !== "idle";
  return (
    <Card>
      <CardHeader title={status === "blocked" ? "Blocker report" : "Final report"} icon={<ScrollText />} description="Written by the studio at delivery, or when the project is blocked" />
      <div className="p-4 sm:p-5">
        {isLoading ? (
          <div className="space-y-2"><Skeleton className="h-5 w-1/3" /><Skeleton className="h-4" /><Skeleton className="h-4 w-4/5" /></div>
        ) : error ? (
          <ErrorState error={error} onRetry={() => void refetch()} />
        ) : data ? (
          <Markdown>{data}</Markdown>
        ) : (
          <EmptyState compact icon={<ScrollText />} title="No report yet" description="A final report is written when the project is delivered; a blocker report if it gets blocked." />
        )}
      </div>
    </Card>
  );
}

function DocsBrowser({ data }: { data: ProjectBundle }) {
  const docs = useMemo(() => data.docs.filter((d) => !d.path.startsWith("references-bin/")), [data.docs]);
  const [path, setPath] = useState<string | null>(null);
  const current = path ?? docs[0]?.path ?? null;
  const doc = useDoc(data.project.id, current);
  const isJson = current?.endsWith(".json");
  const isMd = current?.endsWith(".md");

  return (
    <Card>
      <CardHeader title="Project memory" icon={<FolderTree />} description="Living documents the agents read and maintain: requirements, architecture, decisions, plans" actions={<span className="font-mono text-[11px] text-subtle">{docs.length} docs</span>} />
      {docs.length ? (
        <div className="grid min-h-80 grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)]">
          <nav aria-label="Memory documents" className="max-h-48 overflow-y-auto border-b border-border p-2 md:max-h-[560px] md:border-b-0 md:border-r">
            {docs.map((d) => (
              <button
                key={d.path}
                type="button"
                onClick={() => setPath(d.path)}
                className={cn("flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-surface-2 cursor-pointer", d.path === current && "bg-surface-3")}
              >
                <FileText className="size-3.5 shrink-0 text-subtle" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{d.path}</span>
                <span className="shrink-0 text-[10px] text-subtle">v{d.version}</span>
              </button>
            ))}
          </nav>
          <div className="min-w-0 p-4 md:max-h-[560px] md:overflow-y-auto md:p-5">
            {current && (
              <div className="mb-3 flex flex-wrap items-center gap-x-2 text-[11px] text-subtle">
                <span className="font-mono text-muted">{current}</span>
                {(() => {
                  const d = docs.find((x) => x.path === current);
                  return d ? <span>· {formatBytes(d.size)} · updated {formatDateTime(d.updatedAt)}</span> : null;
                })()}
              </div>
            )}
            {doc.isLoading ? (
              <div className="space-y-2"><Skeleton className="h-5 w-1/3" /><Skeleton className="h-4" /><Skeleton className="h-4 w-4/5" /></div>
            ) : doc.error ? (
              <ErrorState error={doc.error} onRetry={() => void doc.refetch()} />
            ) : doc.data !== undefined ? (
              isMd ? (
                <Markdown>{doc.data}</Markdown>
              ) : (
                <pre className="overflow-auto whitespace-pre-wrap rounded-md border border-border bg-[#0a101b] p-3 font-mono text-[11.5px] text-[#b5c2d6]">{isJson ? prettyJson(doc.data) : doc.data}</pre>
              )
            ) : null}
          </div>
        </div>
      ) : (
        <EmptyState compact icon={<FolderTree />} title="No memory documents yet" description="Requirements analysis writes the first documents." />
      )}
    </Card>
  );
}

function prettyJson(s: string): string {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}
