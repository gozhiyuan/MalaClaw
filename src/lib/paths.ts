import path from "node:path";

// ── Project-local paths (git-committed) ─────────────────────────────────────

export function resolveManifestPath(projectDir: string = process.cwd()): string {
  return path.join(projectDir, "malaclaw.yaml");
}
