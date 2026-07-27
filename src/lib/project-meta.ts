import path from "node:path";
import type { ManifestProject } from "./schema.js";

export type ResolvedProjectMeta = {
  id: string;
  name?: string;
  description?: string;
  attachedAgents: string[];
  projectDir: string;
};

function slugifySegment(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export function defaultProjectName(projectDir: string = process.cwd()): string {
  return path.basename(path.resolve(projectDir)) || "project";
}

export function defaultProjectId(projectDir: string = process.cwd()): string {
  return slugifySegment(defaultProjectName(projectDir));
}

export function resolveProjectMeta(
  project: ManifestProject | undefined,
  projectDir: string = process.cwd(),
): ResolvedProjectMeta {
  const id = slugifySegment(project?.id ?? defaultProjectId(projectDir));
  const name = project?.name ?? defaultProjectName(projectDir);

  return {
    id,
    name,
    description: project?.description,
    attachedAgents: project?.attached_agents ?? [],
    projectDir: path.resolve(projectDir),
  };
}

export function formatProjectLabel(project: Pick<ResolvedProjectMeta, "id" | "name">): string {
  return project.name && project.name !== project.id
    ? `${project.name} (${project.id})`
    : project.id;
}
