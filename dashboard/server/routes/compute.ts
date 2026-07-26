import type { FastifyPluginAsync } from "fastify";
import { listComputeJobs } from "../services/compute-reader.js";
import { resolveRunWorkspace } from "../services/run-reader.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/runs/:runId/compute", async (request) => {
    const runId = (request.params as { runId: string }).runId;
    return listComputeJobs(await resolveRunWorkspace(runId));
  });
};
export default routes;
