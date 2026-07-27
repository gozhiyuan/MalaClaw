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
};
export default routes;
