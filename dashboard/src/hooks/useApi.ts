import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { Overview } from "../lib/types";
import { dashboardAuthHeaders } from "../lib/dashboard-auth";

const BASE = "/api";

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(`${BASE}${url}`, { headers: dashboardAuthHeaders() });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

export function useOverview() {
  return useQuery<Overview>({
    queryKey: ["overview"],
    queryFn: () => fetchJson("/overview"),
    // Events update immediately; reconciliation covers tabs that missed a reconnect.
    refetchInterval: 30_000,
  });
}

export type DashboardRun = {
  id: string; projectId: string; projectName: string; status: string; updatedAt: string;
  phases: Record<string, string>;
  phaseCatalog: Array<{ id: string; title: string; description?: string }>;
  phaseSummaries: Array<{ id: string; title: string; description?: string; status: string; completedUnits: number; totalUnits: number; runningUnits: number; failedUnits: number }>;
  currentPhase?: string;
  pendingApprovals: Array<{ id: string; stageId: string; stepId?: string; itemId?: string; artifacts: string[] }>;
  units: Array<{ id: string; phase?: string; status: string; attempts: number; rounds?: number; lastError?: string; requestedRuntime?: string; actualRuntime?: string; requestedModel?: string; actualModel?: string; requestedModelReasoningEffort?: string; actualModelReasoningEffort?: string }>;
  events: Array<Record<string, unknown>>;
};
export function useRun(runId: string) { return useQuery<DashboardRun>({ queryKey: ["runs", runId], queryFn: () => fetchJson(`/runs/${encodeURIComponent(runId)}`), enabled: Boolean(runId), refetchInterval: 30_000 }); }
export type DashboardAuthorization = {
  mode: "unattended"; configSha256: string; issuedAt?: string; expiresAt?: string; expired: boolean;
  approvedBy?: string; networkPolicy?: string; allowedHosts: string[]; allowedSecretNames: string[]; limits: Record<string, number>;
};
export type DashboardReproductionVerdict = { claim_id?: string; verdict?: string; rationale?: string; deviations?: string[]; observed_values?: Record<string, number> };
export type DashboardLineage = {
  lineage: { champion_node_id?: string; nodes?: Array<{ id?: string; parent_id?: string | null; status?: string; round_id?: string }> };
  researchState: { current_round?: number; status?: string } | null;
  deadEnds: Array<{ candidate_node_id?: string; id?: string; hypothesis_family?: string; outcome?: string; reason?: string }>;
  studyAudits: Array<{ studyId: string; audit: { status?: string } }>;
  teams: { teams?: Array<{ id?: string; hypothesis_scope?: string; members?: Array<{ id?: string; role?: string }> }> } | null;
  reproduction: DashboardReproductionVerdict[];
  authorization: DashboardAuthorization | null;
};
export function useRunLineage(runId: string) { return useQuery<DashboardLineage>({ queryKey: ["runs", runId, "lineage"], queryFn: () => fetchJson(`/runs/${encodeURIComponent(runId)}/lineage`), enabled: Boolean(runId), retry: false, refetchInterval: 30_000 }); }
export type DashboardComputeJob = { studyId: string; adapterId: string; jobId: string; submittedAt: string };
export function useRunCompute(runId: string) { return useQuery<DashboardComputeJob[]>({ queryKey: ["runs", runId, "compute"], queryFn: () => fetchJson(`/runs/${encodeURIComponent(runId)}/compute`), enabled: Boolean(runId), refetchInterval: 30_000 }); }
/** Every registered run, for the global active-runs surface. */
export function useRuns() { return useQuery<DashboardRun[]>({ queryKey: ["runs"], queryFn: () => fetchJson("/runs"), refetchInterval: 30_000 }); }
export function useRunAction(runId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ action, confirmed = false }: { action: "pause" | "resume" | "cancel"; confirmed?: boolean }) => {
      const response = await fetch(`${BASE}/runs/${encodeURIComponent(runId)}/${action}`, { method: "POST", headers: { "Content-Type": "application/json", ...dashboardAuthHeaders() }, body: JSON.stringify({ confirmed }) });
      if (!response.ok) throw new Error((await response.json().catch(() => ({ error: response.statusText }))).error ?? response.statusText);
      return response.json();
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["runs", runId] }); qc.invalidateQueries({ queryKey: ["overview"] }); },
  });
}

export type DashboardReview = { id: string; runId: string; projectName: string; kind: "human" | "budget"; stageId: string; artifacts: string[]; question?: string; choices?: string[]; responseSchemaRef?: string; waitingSince: string; risk: "review" | "spend" };
export function useReviews() { return useQuery<DashboardReview[]>({ queryKey: ["reviews"], queryFn: () => fetchJson("/reviews"), refetchInterval: 30_000 }); }
export function useRespondToReview() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: async ({ id, runId, response }: { id: string; runId: string; response: unknown }) => {
    const res = await fetch(`${BASE}/reviews/${encodeURIComponent(id)}/respond`, { method: "POST", headers: { "Content-Type": "application/json", ...dashboardAuthHeaders() }, body: JSON.stringify({ runId, response }) }); if (!res.ok) throw new Error((await res.json()).error); return res.json();
  }, onSuccess: () => { qc.invalidateQueries({ queryKey: ["reviews"] }); qc.invalidateQueries({ queryKey: ["runs"] }); qc.invalidateQueries({ queryKey: ["overview"] }); } });
}
export function useApproveBudget() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: async ({ id, runId }: { id: string; runId: string }) => {
    const res = await fetch(`${BASE}/reviews/${encodeURIComponent(id)}/approve-budget`, { method: "POST", headers: { "Content-Type": "application/json", ...dashboardAuthHeaders() }, body: JSON.stringify({ runId, confirmed: true }) }); if (!res.ok) throw new Error((await res.json()).error); return res.json();
  }, onSuccess: () => { qc.invalidateQueries({ queryKey: ["reviews"] }); qc.invalidateQueries({ queryKey: ["runs"] }); qc.invalidateQueries({ queryKey: ["overview"] }); } });
}

export type DashboardArtifact = { id: string; path: string; kind: "markdown" | "json" | "jsonl" | "image" | "pdf" | "csv" | "text"; bytes: number };
export function useRunArtifacts(runId: string) { return useQuery<DashboardArtifact[]>({ queryKey: ["runs", runId, "artifacts"], queryFn: () => fetchJson(`/runs/${encodeURIComponent(runId)}/artifacts`), enabled: Boolean(runId) }); }
export function useArtifactPreview(runId: string, artifactId?: string) { return useQuery<{ artifact: DashboardArtifact; content: string; truncated: boolean }>({ queryKey: ["runs", runId, "artifacts", artifactId], queryFn: () => fetchJson(`/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId!)}`), enabled: Boolean(runId && artifactId) }); }
