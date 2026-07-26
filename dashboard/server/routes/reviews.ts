import type { FastifyPluginAsync } from "fastify";
import { approveFlow, respondToApproval } from "../../../dist/lib/workflow/engine.js";
import { resolveRunWorkspace } from "../services/run-reader.js";
import { listPendingReviews } from "../services/review-reader.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/reviews", async () => listPendingReviews());
  app.post("/api/reviews/:id/respond", async (request) => {
    const approvalId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { runId?: string; response?: unknown };
    if (!body.runId) throw Object.assign(new Error("runId is required"), { statusCode: 400 });
    if (body.response === undefined) throw Object.assign(new Error("response is required"), { statusCode: 400 });
    const workspace = await resolveRunWorkspace(body.runId);
    return respondToApproval(workspace, approvalId, body.response);
  });
  app.post("/api/reviews/:id/approve-budget", async (request) => {
    const approvalId = (request.params as { id: string }).id;
    const body = (request.body ?? {}) as { runId?: string; confirmed?: boolean };
    if (!body.runId || body.confirmed !== true) throw Object.assign(new Error("runId and confirmed: true are required for budget approval"), { statusCode: 400 });
    return approveFlow(await resolveRunWorkspace(body.runId), approvalId);
  });
};
export default routes;
