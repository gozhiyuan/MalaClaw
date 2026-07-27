import type { FastifyPluginAsync } from "fastify";
import { modulePalette, preflightManifest, readStudioDocument, saveManifest, type SaveStrategy } from "../services/studio.js";

const STRATEGIES: SaveStrategy[] = ["migrate", "reopen", "reset"];

const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/studio", async () => {
    const document = await readStudioDocument();
    return { yaml: document.yaml, palette: modulePalette() };
  });

  app.post("/api/studio/preflight", async (request) => {
    const body = (request.body ?? {}) as { yaml?: string };
    if (typeof body.yaml !== "string") throw Object.assign(new Error("yaml is required"), { statusCode: 400 });
    return preflightManifest(body.yaml);
  });

  app.post("/api/studio/save", async (request) => {
    const body = (request.body ?? {}) as { yaml?: string; strategy?: string; confirmed?: boolean };
    if (typeof body.yaml !== "string") throw Object.assign(new Error("yaml is required"), { statusCode: 400 });
    if (body.strategy !== undefined && !STRATEGIES.includes(body.strategy as SaveStrategy)) {
      throw Object.assign(new Error(`strategy must be one of ${STRATEGIES.join(", ")}`), { statusCode: 400 });
    }
    return saveManifest(body.yaml, { strategy: body.strategy as SaveStrategy | undefined, confirmed: body.confirmed === true });
  });
};
export default routes;
