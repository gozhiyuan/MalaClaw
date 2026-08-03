import path from "node:path";
import type { FastifyPluginAsync } from "fastify";
import { downloadArtifact, listArtifacts, readArtifact } from "../services/artifact-reader.js";
import { resolveRunWorkspace } from "../services/run-reader.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/runs/:runId/artifacts", async (request) => listArtifacts(await resolveRunWorkspace((request.params as { runId: string }).runId)));
  app.get("/api/runs/:runId/artifacts/:artifactId", async (request) => {
    const { runId, artifactId } = request.params as { runId: string; artifactId: string };
    return readArtifact(await resolveRunWorkspace(runId), artifactId);
  });
  app.get("/api/runs/:runId/artifacts/:artifactId/download", async (request, reply) => {
    const { runId, artifactId } = request.params as { runId: string; artifactId: string };
    const { artifact, content } = await downloadArtifact(await resolveRunWorkspace(runId), artifactId);
    return reply
      .header("Content-Type", "application/octet-stream")
      .header("Content-Disposition", `attachment; filename="${encodeURIComponent(artifact.path.split("/").at(-1) ?? "artifact")}"`)
      .header("X-Content-Type-Options", "nosniff")
      .send(content);
  });
  // A concrete media type per extension. `image/*` is an Accept wildcard, not
  // a response type: paired with nosniff it stops the browser rendering at all.
  const INLINE_TYPES: Record<string, string> = {
    ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  };
  // Binary artifacts stay behind the declared-output allowlist, but a PDF is
  // useful to inspect in the browser.  This is deliberately a separate,
  // explicit endpoint from the bounded text-preview API and from download.
  app.get("/api/runs/:runId/artifacts/:artifactId/view", async (request, reply) => {
    const { runId, artifactId } = request.params as { runId: string; artifactId: string };
    const { artifact, content } = await downloadArtifact(await resolveRunWorkspace(runId), artifactId);
    const contentType = artifact.kind === "pdf" || artifact.kind === "image"
      ? INLINE_TYPES[path.extname(artifact.path).toLowerCase()]
      : undefined;
    if (!contentType) throw Object.assign(new Error("Only PDF and image artifacts can be viewed inline"), { statusCode: 415 });
    // An artifact is worker output, so it is untrusted here. SVG is a
    // scriptable XML document and a PDF can carry embedded JavaScript; either
    // would otherwise run on the dashboard's own origin, next to the flow
    // control APIs. `sandbox` withholds that origin and blocks script
    // execution while still letting the browser render the artifact. SVG
    // additionally gets `default-src 'none'`, which stops a figure from
    // referencing a remote image or font to phone home; it is not applied to
    // PDFs, whose built-in viewer resources vary by browser.
    const policy = contentType === "image/svg+xml" ? "sandbox; default-src 'none'" : "sandbox";
    return reply
      .header("Content-Type", contentType)
      .header("Content-Security-Policy", policy)
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Disposition", `inline; filename="${encodeURIComponent(artifact.path.split("/").at(-1) ?? "artifact")}"`)
      .header("X-Content-Type-Options", "nosniff")
      .send(content);
  });
};
export default routes;
