import { loadRuntimeState } from "../../../dist/lib/runtime.js";

/**
 * The runtime registry is the trust boundary for dashboard project roots.
 * Never enumerate arbitrary filesystem paths from a browser request.
 */
export type RegisteredProject = { id: string; name: string; projectDir: string; entryTeam?: string; packs: string[] };

export async function listRegisteredProjects(): Promise<RegisteredProject[]> {
  const state = await loadRuntimeState();
  return state.projects
    .filter((project) => typeof project.project_dir === "string" && project.project_dir.length > 0)
    .map((project) => ({ id: project.id, name: project.name ?? project.id, projectDir: project.project_dir, entryTeam: project.entry_team, packs: project.packs ?? [] }))
    .sort((left, right) => left.name.localeCompare(right.name));
}
