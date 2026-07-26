import type { FastifyPluginAsync } from "fastify";
import { buildOverview } from "../services/overview.js";

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/overview", async () => buildOverview());
};

export default routes;
