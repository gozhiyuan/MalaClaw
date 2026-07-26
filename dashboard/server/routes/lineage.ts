import type { FastifyPluginAsync } from "fastify";
import { readLineageView } from "../services/lineage-reader.js";
import { resolveRunWorkspace } from "../services/run-reader.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/runs/:runId/lineage", async (request) => {
    const runId = (request.params as { runId: string }).runId;
    return readLineageView(await resolveRunWorkspace(runId));
  });
};
export default routes;
