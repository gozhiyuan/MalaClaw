import { loadFlowState } from "../../../dist/lib/workflow/state.js";
import { listRegisteredProjects } from "./project-registry.js";

export type ReviewView = {
  id: string; runId: string; projectName: string; kind: "human" | "budget"; stageId: string; stepId?: string; itemId?: string;
  artifacts: string[]; question?: string; choices?: string[]; responseSchemaRef?: string; waitingSince: string; risk: "review" | "spend";
};

/** A global projection over only runtime-registered workspaces. */
export async function listPendingReviews(): Promise<ReviewView[]> {
  const projects = await listRegisteredProjects();
  const reviews: ReviewView[] = [];
  for (const project of projects) {
    const state = await loadFlowState(project.projectDir).catch(() => null);
    if (!state) continue;
    for (const approval of state.pendingApprovals) {
      const kind = approval.kind === "budget" ? "budget" : "human";
      reviews.push({ id: approval.id, runId: project.id, projectName: project.name, kind, stageId: approval.stageId, ...(approval.stepId ? { stepId: approval.stepId } : {}), ...(approval.itemId ? { itemId: approval.itemId } : {}), artifacts: approval.artifacts, ...(approval.request?.question ? { question: approval.request.question } : {}), ...(approval.request?.choices ? { choices: approval.request.choices } : {}), ...(approval.request?.response_schema_ref ? { responseSchemaRef: approval.request.response_schema_ref } : {}), waitingSince: state.updatedAt, risk: kind === "budget" ? "spend" : "review" });
    }
  }
  return reviews.sort((left, right) => left.waitingSince.localeCompare(right.waitingSince));
}
