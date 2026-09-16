import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyPluginAsync } from "fastify";
import {
  compareBuilds,
  currentBuildIdentity,
  readBuildIdentity,
  SUPPORTED_IR_VERSIONS,
} from "../../../dist/lib/build-identity.js";

/**
 * What this dashboard is, and whether it agrees with the CLI beside it.
 *
 * The dashboard bundles its own copy of the engine modules. When that copy is
 * stale it does not crash — it deserializes run state with an older schema and
 * produces a plausible wrong answer, or an unexplained "Could not load runs".
 * This endpoint is where that becomes a named problem with a command attached.
 *
 * It returns 200 even when the builds disagree: the page must still render in
 * order to show the person why it cannot be trusted.
 */
const routes: FastifyPluginAsync = async (app) => {
  app.get("/api/health", async () => {
    // This file compiles to dashboard/dist/server/routes/, beside the copied
    // runtime it is actually importing.
    const bundledDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const [dashboard, cli] = await Promise.all([
      readBuildIdentity(bundledDist),
      currentBuildIdentity(),
    ]);
    const problems = compareBuilds(cli, dashboard);
    return {
      ok: problems.length === 0,
      supportedIrVersions: [...SUPPORTED_IR_VERSIONS],
      cli: cli ?? null,
      dashboard: dashboard ?? null,
      problems,
    };
  });
};
export default routes;
