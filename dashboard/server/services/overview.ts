import { loadFlowState } from "../../../dist/lib/workflow/state.js";
import { listRegisteredProjects } from "./project-registry.js";

export type OverviewRun = {
  projectId: string;
  status: string;
  totalUnits: number;
  runningUnits: number;
  failedUnits: number;
  pendingApprovals: number;
  blockers: number;
};

/** A compact, read-only projection for the operator cockpit. */
export async function buildOverview() {
  const projects = await listRegisteredProjects();
  const runs: OverviewRun[] = [];
  for (const project of projects) {
    const state = await loadFlowState(project.projectDir).catch(() => null);
    if (!state) continue;
    const units = Object.values(state.units);
    runs.push({
      projectId: project.id,
      status: state.status,
      totalUnits: units.length,
      runningUnits: units.filter((unit) => unit.status === "running").length,
      failedUnits: units.filter((unit) => unit.status === "failed").length,
      pendingApprovals: state.pendingApprovals?.length ?? 0,
      // Flow state represents an interruption as failed/pending plus an approval;
      // it intentionally has no separate "blocked" unit status.
      blockers: 0,
    });
  }
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    projects,
    activeRuns: runs.filter((run) => run.status === "running" || run.runningUnits > 0),
    attentionRuns: runs.filter((run) => run.failedUnits > 0 || run.pendingApprovals > 0 || run.blockers > 0),
  };
}
