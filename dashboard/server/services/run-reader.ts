import { loadFlowState, readEvents } from "../../../dist/lib/workflow/state.js";
import { listRegisteredProjects, type RegisteredProject } from "./project-registry.js";

export type RunUnitView = {
  id: string; status: string; attempts: number; rounds?: number; lastError?: string;
  requestedRuntime?: string; actualRuntime?: string;
};
export type RunView = {
  id: string; projectId: string; projectName: string; status: string; updatedAt: string;
  pendingApprovals: Array<{ id: string; stageId: string; stepId?: string; itemId?: string; artifacts: string[] }>;
  units: RunUnitView[]; events: Array<Record<string, unknown>>;
};

async function registeredRun(runId: string): Promise<RegisteredProject> {
  const project = (await listRegisteredProjects()).find((item) => item.id === runId);
  if (!project) throw Object.assign(new Error(`Unknown registered run ${runId}`), { statusCode: 404 });
  return project;
}

/** One local workspace currently owns at most one durable flow. The public run
 * id is the runtime-registry project id, never a browser-provided filesystem path. */
export async function readRun(runId: string): Promise<RunView | null> {
  const project = await registeredRun(runId);
  const state = await loadFlowState(project.projectDir);
  if (!state) return null;
  const events = await readEvents(project.projectDir).catch(() => []);
  return {
    id: project.id, projectId: project.id, projectName: project.name, status: state.status, updatedAt: state.updatedAt,
    pendingApprovals: state.pendingApprovals.map((item) => ({ id: item.id, stageId: item.stageId, ...(item.stepId ? { stepId: item.stepId } : {}), ...(item.itemId ? { itemId: item.itemId } : {}), artifacts: item.artifacts })),
    units: Object.entries(state.units).map(([id, unit]) => ({ id, status: unit.status, attempts: unit.attempts, ...(unit.rounds !== undefined ? { rounds: unit.rounds } : {}), ...(unit.lastError ? { lastError: unit.lastError } : {}), ...(unit.requestedRuntime ? { requestedRuntime: unit.requestedRuntime } : {}), ...(unit.actualRuntime ? { actualRuntime: unit.actualRuntime } : {}) })),
    events: events.slice(-100) as Array<Record<string, unknown>>,
  };
}

export async function listRuns(): Promise<RunView[]> {
  const projects = await listRegisteredProjects();
  const runs = await Promise.all(projects.map((project) => readRun(project.id)));
  return runs.filter((item): item is RunView => item !== null).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function resolveRunWorkspace(runId: string): Promise<string> { return (await registeredRun(runId)).projectDir; }
