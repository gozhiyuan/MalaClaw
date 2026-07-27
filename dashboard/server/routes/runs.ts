import type { FastifyPluginAsync } from "fastify";
import { cancelFlow, pauseFlow, resumeFlow } from "../../../dist/lib/workflow/engine.js";
import { listRuns, readRun, resolveRunWorkspace } from "../services/run-reader.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/runs", async () => listRuns());
  app.get("/api/runs/:runId", async (request, reply) => {
    const run = await readRun((request.params as { runId: string }).runId);
    return run ?? reply.status(404).send({ error: "No flow state for this project", code: "NOT_FOUND", details: {} });
  });
  app.get("/api/runs/:runId/units", async (request, reply) => {
    const run = await readRun((request.params as { runId: string }).runId);
    return run ? run.units : reply.status(404).send({ error: "No flow state for this project", code: "NOT_FOUND", details: {} });
  });
  app.get("/api/runs/:runId/events", async (request, reply) => {
    const run = await readRun((request.params as { runId: string }).runId);
    return run ? run.events : reply.status(404).send({ error: "No flow state for this project", code: "NOT_FOUND", details: {} });
  });
  app.post("/api/runs/:runId/:action", async (request) => {
    const { runId, action } = request.params as { runId: string; action: string };
    const workspace = await resolveRunWorkspace(runId);
    const body = (request.body ?? {}) as { confirmed?: boolean };
    if (action === "pause") return pauseFlow(workspace);
    if (action === "resume") return resumeFlow(workspace);
    if (action === "cancel") {
      if (body.confirmed !== true) throw Object.assign(new Error("Cancellation requires confirmed: true"), { statusCode: 400 });
      return cancelFlow(workspace);
    }
    throw Object.assign(new Error(`Unsupported run action ${action}`), { statusCode: 404 });
  });
};
export default routes;
