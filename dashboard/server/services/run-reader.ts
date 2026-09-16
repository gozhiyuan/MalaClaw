import { loadFlowState, readEvents } from "../../../dist/lib/workflow/state.js";
import { listRegisteredProjects, type RegisteredProject } from "./project-registry.js";

export type RunUnitView = {
  id: string; phase?: string; status: string; attempts: number; rounds?: number; lastError?: string;
  requestedRuntime?: string; actualRuntime?: string;
  requestedModel?: string; actualModel?: string;
  requestedModelReasoningEffort?: string; actualModelReasoningEffort?: string;
};
export type RunView = {
  id: string; projectId: string; projectName: string; status: string; updatedAt: string;
  phases: Record<string, string>;
  phaseCatalog: Array<{ id: string; title: string; description?: string }>;
  phaseSummaries: Array<{ id: string; title: string; description?: string; status: string; completedUnits: number; totalUnits: number; runningUnits: number; failedUnits: number }>;
  currentPhase?: string;
  pendingApprovals: Array<{ id: string; stageId: string; stepId?: string; itemId?: string; artifacts: string[] }>;
  units: RunUnitView[]; events: Array<Record<string, unknown>>;
  /** Set when this run's state could not be read. The run is still listed so
   *  one corrupt workspace cannot hide every healthy one. */
  unreadable?: { code: string; message: string; action: string };
};

async function registeredRun(runId: string): Promise<RegisteredProject> {
  const project = (await listRegisteredProjects()).find((item) => item.id === runId);
  if (!project) throw Object.assign(new Error(`Unknown registered run ${runId}`), { statusCode: 404 });
  return project;
}

/** One local workspace currently owns at most one durable flow. The public run
 * id is the manifest project id, never a browser-provided filesystem path. */
export async function readRun(runId: string): Promise<RunView | null> {
  const project = await registeredRun(runId);
  const state = await loadFlowState(project.projectDir);
  if (!state) return null;
  const events = await readEvents(project.projectDir).catch(() => []);
  const phaseCatalog = state.phaseCatalog.length > 0
    ? state.phaseCatalog
    : Object.keys(state.phases).map((id) => ({ id, title: id.replaceAll("_", " ") }));
  const unitEntries = Object.entries(state.units);
  const phaseSummaries = phaseCatalog.map((phase) => {
    const units = unitEntries.filter(([, unit]) => unit.phase === phase.id).map(([, unit]) => unit);
    return {
      ...phase,
      status: state.phases[phase.id] ?? "pending",
      completedUnits: units.filter((unit) => ["succeeded", "skipped"].includes(unit.status)).length,
      totalUnits: units.length,
      runningUnits: units.filter((unit) => unit.status === "running").length,
      failedUnits: units.filter((unit) => unit.status === "failed").length,
    };
  });
  const currentPhase = phaseSummaries.find((phase) => phase.status === "running")?.id
    ?? phaseSummaries.find((phase) => phase.status === "failed")?.id
    ?? phaseSummaries.find((phase) => phase.status === "pending")?.id
    ?? phaseSummaries.at(-1)?.id;
  return {
    id: project.id, projectId: project.id, projectName: project.name, status: state.status, updatedAt: state.updatedAt,
    phases: state.phases,
    phaseCatalog,
    phaseSummaries,
    ...(currentPhase ? { currentPhase } : {}),
    pendingApprovals: state.pendingApprovals.map((item) => ({ id: item.id, stageId: item.stageId, ...(item.stepId ? { stepId: item.stepId } : {}), ...(item.itemId ? { itemId: item.itemId } : {}), artifacts: item.artifacts })),
    units: unitEntries.map(([id, unit]) => ({ id, ...(unit.phase ? { phase: unit.phase } : {}), status: unit.status, attempts: unit.attempts, ...(unit.rounds !== undefined ? { rounds: unit.rounds } : {}), ...(unit.lastError ? { lastError: unit.lastError } : {}), ...(unit.requestedRuntime ? { requestedRuntime: unit.requestedRuntime } : {}), ...(unit.actualRuntime ? { actualRuntime: unit.actualRuntime } : {}), ...(unit.requestedModel ? { requestedModel: unit.requestedModel } : {}), ...(unit.actualModel ? { actualModel: unit.actualModel } : {}), ...(unit.requestedModelReasoningEffort ? { requestedModelReasoningEffort: unit.requestedModelReasoningEffort } : {}), ...(unit.actualModelReasoningEffort ? { actualModelReasoningEffort: unit.actualModelReasoningEffort } : {}) })),
    events: events.slice(-100) as Array<Record<string, unknown>>,
  };
}

/**
 * A placeholder row for a run whose state cannot be deserialized.
 *
 * The alternative — and what this replaces — was `Promise.all`, where one
 * workspace with a malformed or incompatible `state.json` rejected the whole
 * request and the UI rendered "Could not load runs" for every project the
 * person had. A run nobody can read is information, not a reason to hide the
 * nine that are fine.
 */
function unreadableRun(project: RegisteredProject, error: unknown): RunView {
  const message = error instanceof Error ? error.message : String(error);
  return {
    id: project.id, projectId: project.id, projectName: project.name,
    status: "unreadable", updatedAt: new Date(0).toISOString(),
    phases: {}, phaseCatalog: [], phaseSummaries: [], pendingApprovals: [], units: [], events: [],
    unreadable: {
      code: "state_unreadable",
      // The message is the loader's own diagnosis (a schema path, a parse
      // position); it names artifacts, not credentials.
      message: `${project.name}: ${message}`,
      action: `Inspect ${project.projectDir}/.malaclaw/flow/state.json, or run \`malaclaw flow diagnose\` in that workspace. Other runs are unaffected.`,
    },
  };
}

export async function listRuns(): Promise<RunView[]> {
  const projects = await listRegisteredProjects();
  const runs = await Promise.all(projects.map(async (project) => {
    try {
      return await readRun(project.id);
    } catch (error) {
      return unreadableRun(project, error);
    }
  }));
  return runs.filter((item): item is RunView => item !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function resolveRunWorkspace(runId: string): Promise<string> { return (await registeredRun(runId)).projectDir; }
