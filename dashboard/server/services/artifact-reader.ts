import fs from "node:fs/promises";
import path from "node:path";
import { loadManifest } from "../../../dist/lib/loader.js";
import { isSafeWorkspacePath, resolveWithin } from "../../../dist/lib/workflow/safe-paths.js";

const MAX_PREVIEW_BYTES = 256_000;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const BLOCKED_SEGMENTS = new Set([".env", ".git", "node_modules"]);
export type ArtifactView = { id: string; path: string; kind: "markdown" | "json" | "jsonl" | "image" | "pdf" | "csv" | "text"; bytes: number };

function artifactKind(file: string): ArtifactView["kind"] {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".md") return "markdown"; if (ext === ".json") return "json"; if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) return "image"; if (ext === ".pdf") return "pdf"; if (ext === ".csv") return "csv"; return "text";
}
function isPermitted(rel: string): boolean { return isSafeWorkspacePath(rel) && !rel.includes("{{") && !rel.includes("*") && !rel.split(/[\\/]/).some((part) => BLOCKED_SEGMENTS.has(part) || part.startsWith(".env")); }
function idFor(rel: string): string { return Buffer.from(rel, "utf8").toString("base64url"); }
function decodeId(id: string): string { try { return Buffer.from(id, "base64url").toString("utf8"); } catch { return ""; } }

function collectOutputs(stages: readonly unknown[], paths: Set<string>): void {
  for (const item of stages) {
    if (!item || typeof item !== "object") continue;
    const stage = item as { outputs?: unknown; stages?: unknown[]; steps?: unknown[] };
    if (Array.isArray(stage.outputs)) for (const output of stage.outputs) if (typeof output === "string" && isPermitted(output)) paths.add(output);
    if (Array.isArray(stage.stages)) collectOutputs(stage.stages, paths);
    if (Array.isArray(stage.steps)) collectOutputs(stage.steps, paths);
  }
}

export async function listArtifacts(workspace: string): Promise<ArtifactView[]> {
  const manifest = await loadManifest(workspace);
  const declared = new Set<string>(); collectOutputs(manifest.workflow?.stages ?? [], declared);
  const views: ArtifactView[] = [];
  for (const rel of declared) try {
    const stat = await fs.stat(resolveWithin(workspace, rel));
    if (stat.isFile()) views.push({ id: idFor(rel), path: rel, kind: artifactKind(rel), bytes: stat.size });
  } catch { /* an unproduced declared output is not an artifact yet */ }
  return views.sort((left, right) => left.path.localeCompare(right.path));
}

export async function readArtifact(workspace: string, artifactId: string): Promise<{ artifact: ArtifactView; content: string; truncated: boolean }> {
  const artifact = await resolveArtifact(workspace, artifactId);
  if (["image", "pdf"].includes(artifact.kind)) throw Object.assign(new Error("Binary artifacts require an explicit download endpoint"), { statusCode: 415 });
  // Read a bounded prefix rather than the whole file. A declared output such as
  // reports/failures.ndjson can grow to gigabytes, and reading it before
  // truncating would let one preview request exhaust dashboard memory.
  const handle = await fs.open(resolveWithin(workspace, artifact.path), "r");
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.allocUnsafe(Math.min(size, MAX_PREVIEW_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    // `stream: true` withholds a trailing incomplete UTF-8 sequence instead of
    // emitting U+FFFD, so cutting at a byte boundary cannot corrupt the preview.
    const content = new TextDecoder("utf-8").decode(buffer.subarray(0, bytesRead), { stream: true });
    return { artifact, content, truncated: size > MAX_PREVIEW_BYTES };
  } finally {
    await handle.close();
  }
}

/** Resolve from the current manifest on every request: IDs are opaque handles,
 * never filesystem paths supplied by the browser. */
async function resolveArtifact(workspace: string, artifactId: string): Promise<ArtifactView> {
  const rel = decodeId(artifactId);
  const artifact = (await listArtifacts(workspace)).find((item) => item.id === artifactId && item.path === rel);
  if (!artifact) throw Object.assign(new Error("Artifact is not declared or is unavailable"), { statusCode: 404 });
  return artifact;
}

/** Download is deliberate and bounded by the same declared-output allowlist as
 * preview. It supports binary evidence without exposing arbitrary workspace
 * files through the dashboard. */
export async function downloadArtifact(workspace: string, artifactId: string): Promise<{ artifact: ArtifactView; content: Buffer }> {
  const artifact = await resolveArtifact(workspace, artifactId);
  // Refuse rather than buffer an unbounded artifact into the response. An
  // operator who needs a file this large should read it from the workspace.
  if (artifact.bytes > MAX_DOWNLOAD_BYTES) {
    throw Object.assign(new Error(`Artifact is ${artifact.bytes} bytes, above the ${MAX_DOWNLOAD_BYTES} byte dashboard download limit`), { statusCode: 413 });
  }
  return { artifact, content: await fs.readFile(resolveWithin(workspace, artifact.path)) };
}
