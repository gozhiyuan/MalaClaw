import path from "node:path";
import { loadManifest } from "../../../dist/lib/loader.js";
import { resolveProjectMeta } from "../../../dist/lib/project-meta.js";

/** A dashboard serves only the workspace from which it was launched. */
export type RegisteredProject = { id: string; name: string; projectDir: string };

let projectDir = process.cwd();

export function configureDashboardProject(nextProjectDir: string): void {
  projectDir = path.resolve(nextProjectDir);
}

export function dashboardProjectDir(): string {
  return projectDir;
}

export async function listRegisteredProjects(): Promise<RegisteredProject[]> {
  const manifest = await loadManifest(projectDir);
  const project = resolveProjectMeta(manifest.project, projectDir);
  return [{ id: project.id, name: project.name ?? project.id, projectDir: project.projectDir }];
}
