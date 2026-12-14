import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "./api";
import { errorMessage } from "./utils";
import type {
  AgentDefinition,
  AuditEntry,
  CatalogMeta,
  ProviderSettings,
  Lesson,
  LogEntry,
  Metrics,
  Overview,
  ProjectBundle,
  ProvidersInfo,
  Skill,
  StudioEvent,
  SystemInfo,
  Worker,
} from "./types";

export const useOverview = () => useQuery({ queryKey: ["overview"], queryFn: () => api.get<Overview>("/api/overview") });

export const useProject = (id: string | undefined) =>
  useQuery({ queryKey: ["project", id], queryFn: () => api.get<ProjectBundle>(`/api/projects/${id}`), enabled: Boolean(id) });

export const useProjectEvents = (id: string, limit = 2000) =>
  useQuery({ queryKey: ["events", id, limit], queryFn: () => api.get<StudioEvent[]>(`/api/projects/${id}/events?limit=${limit}`) });

export const useAudit = (id: string) => useQuery({ queryKey: ["audit", id], queryFn: () => api.get<AuditEntry[]>(`/api/projects/${id}/audit`) });

export const useReport = (id: string, enabled = true) =>
  useQuery({
    queryKey: ["report", id],
    enabled,
    queryFn: async () => {
      try {
        return await api.text(`/api/projects/${id}/report`);
      } catch (e) {
        if ((e as { status?: number }).status === 404) return null;
        throw e;
      }
    },
  });

export const useDoc = (id: string, path: string | null) =>
  useQuery({
    queryKey: ["docs", id, path],
    queryFn: () => api.text(`/api/projects/${id}/docs/${path!.split("/").map(encodeURIComponent).join("/")}`),
    enabled: Boolean(path),
  });

export const useExecutionLogs = (executionId: string | null) =>
  useQuery({
    queryKey: ["logs", executionId],
    queryFn: () => api.get<LogEntry[]>(`/api/executions/${executionId}/logs`),
    enabled: Boolean(executionId),
    staleTime: Infinity,
  });

export const useWorkers = () => useQuery({ queryKey: ["workers"], queryFn: () => api.get<Worker[]>("/api/workers") });
export const useProviders = () => useQuery({ queryKey: ["providers"], queryFn: () => api.get<ProvidersInfo>("/api/providers") });
export const useAgents = () => useQuery({ queryKey: ["agents"], queryFn: () => api.get<AgentDefinition[]>("/api/agents"), staleTime: 60_000 });
export const useSkills = () => useQuery({ queryKey: ["skills"], queryFn: () => api.get<Skill[]>("/api/skills"), staleTime: 60_000 });
export const useCatalogMeta = () => useQuery({ queryKey: ["catalog-meta"], queryFn: () => api.get<CatalogMeta>("/api/catalog/meta"), staleTime: Infinity });
export const useProviderSettings = () => useQuery({ queryKey: ["provider-settings"], queryFn: () => api.get<ProviderSettings>("/api/provider-settings") });
export const useLessons = () => useQuery({ queryKey: ["lessons"], queryFn: () => api.get<Lesson[]>("/api/lessons") });
export const useMetrics = () => useQuery({ queryKey: ["metrics"], queryFn: () => api.get<Metrics>("/api/metrics") });
export const useSystem = () =>
  useQuery({ queryKey: ["system"], queryFn: () => api.get<SystemInfo>("/api/system"), refetchInterval: 5000 });

/** POST helper with toast feedback and invalidation. */
export function useAction<TVars = void>(opts: {
  fn: (v: TVars) => Promise<unknown>;
  success?: string | ((v: TVars) => string);
  invalidate?: QueryKey[];
  onSuccess?: () => void;
}) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: opts.fn,
    onSuccess: (_d, v) => {
      if (opts.success) toast.success(typeof opts.success === "function" ? opts.success(v) : opts.success);
      for (const k of opts.invalidate ?? []) void qc.invalidateQueries({ queryKey: k });
      opts.onSuccess?.();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
}
