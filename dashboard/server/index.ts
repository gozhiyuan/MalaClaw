import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import fastifyCors from "@fastify/cors";
import { existsSync } from "node:fs";
import { addClient, broadcast } from "./ws.js";
import { startWatcher, stopWatcher } from "./watcher.js";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import flowRoutes from "./routes/flow.js";
import healthRoutes, { setCliBuildIdentity } from "./routes/health.js";
import type { BuildIdentity } from "../../dist/lib/build-identity.js";
import overviewRoutes from "./routes/overview.js";
import runRoutes from "./routes/runs.js";
import reviewRoutes from "./routes/reviews.js";
import artifactRoutes from "./routes/artifacts.js";
import lineageRoutes from "./routes/lineage.js";
import computeRoutes from "./routes/compute.js";
import studioRoutes from "./routes/studio.js";
import { loadDashboardServerExtensions } from "./extensions/index.js";
import { configureDashboardProject } from "./services/project-registry.js";
import { createAuthHook } from "./middleware/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type DashboardHost = {
  loadFlowState: (workspaceDir: string) => Promise<unknown>;
  logsDir: (workspaceDir: string) => string;
  approveAllFlow: (workspaceDir: string) => Promise<unknown>;
  approveFlow: (workspaceDir: string, approvalId: string) => Promise<unknown>;
  summarizeUsage: (workspaceDir: string) => Promise<unknown>;
};

/** The dashboard server is compiled beneath dashboard/dist/server, whereas
 * MalaClaw's workflow runtime is compiled beneath the repository's dist/. A
 * source/dev server has a different depth. Resolve the repository root at
 * runtime so both forms load the same workflow host correctly. */
async function loadDashboardHost(): Promise<DashboardHost> {
  const compiledDashboard = path.basename(path.dirname(__dirname)) === "dist";
  const repositoryRoot = compiledDashboard ? path.resolve(__dirname, "../../..") : path.resolve(__dirname, "../..");
  const importFromRuntime = (relativePath: string) => import(pathToFileURL(path.join(repositoryRoot, "dist", relativePath)).href);
  const [state, engine, flow] = await Promise.all([
    importFromRuntime("lib/workflow/state.js"),
    importFromRuntime("lib/workflow/engine.js"),
    importFromRuntime("commands/flow.js"),
  ]);
  return {
    loadFlowState: state.loadFlowState as DashboardHost["loadFlowState"],
    logsDir: state.logsDir as DashboardHost["logsDir"],
    approveAllFlow: engine.approveAllFlow as DashboardHost["approveAllFlow"],
    approveFlow: engine.approveFlow as DashboardHost["approveFlow"],
    summarizeUsage: flow.summarizeUsage as DashboardHost["summarizeUsage"],
  };
}

function resolveClientRoot(): string {
  const candidates = [
    // Built server: dashboard/dist/server -> dashboard/dist/client
    path.join(__dirname, "../client"),
    // Source/dev server: dashboard/server -> dashboard/dist/client
    path.join(__dirname, "../dist/client"),
  ];
  return candidates.find((candidate) => existsSync(path.join(candidate, "index.html"))) ?? candidates[0];
}

function hasBuiltClient(): boolean {
  return existsSync(path.join(resolveClientRoot(), "index.html"));
}

type HttpError = Error & {
  statusCode?: number;
  code?: string;
  validation?: unknown;
};

function asHttpError(error: unknown): HttpError {
  return error instanceof Error ? (error as HttpError) : (new Error(String(error)) as HttpError);
}

export async function createServer(opts: {
  host?: string; port?: number; authToken?: string; projectDir?: string;
  /**
   * The identity of the runtime the LAUNCHING process is executing.
   *
   * Passed in because the dashboard cannot determine it: inside the compiled
   * dashboard every module resolves to the bundled copy of the engine, so
   * anything computed here describes the dashboard build twice over.
   */
  cliBuildIdentity?: BuildIdentity;
} = {}) {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 3456;
  const isDev = process.env.NODE_ENV !== "production";
  const serveBuiltClient = !isDev || hasBuiltClient();

  configureDashboardProject(opts.projectDir ?? process.cwd());
  if (opts.cliBuildIdentity !== undefined) setCliBuildIdentity(opts.cliBuildIdentity);

  const app = Fastify({ logger: false });

  // Auth middleware (if token configured)
  const authHook = createAuthHook(opts.authToken);
  if (authHook) {
    app.addHook("onRequest", authHook);
  }

  // CORS in dev mode only
  if (isDev) {
    await app.register(fastifyCors, { origin: true });
  }

  // WebSocket
  await app.register(fastifyWebsocket);
  app.get("/ws", { websocket: true }, (socket) => {
    addClient(socket);
  });

  // Error handler — returns JSON matching spec error response format
  app.setErrorHandler((error, _request, reply) => {
    const err = asHttpError(error);
    const status = err.statusCode ?? 500;
    reply.status(status).send({
      error: err.message,
      code: err.code ?? "INTERNAL_ERROR",
      details: err.validation ?? {},
    });
  });

  // Serve the built SPA whenever it is available. Source-checkout CLI launches
  // often run with NODE_ENV unset, but users still expect `malaclaw dashboard`
  // to open the built dashboard instead of an API-only Fastify server.
  if (serveBuiltClient) {
    await app.register(fastifyStatic, {
      root: resolveClientRoot(),
      wildcard: false,
    });
    // SPA fallback (only for non-API routes)
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) {
        reply.status(404).send({ error: "Not found", code: "NOT_FOUND", details: {} });
      } else {
        reply.sendFile("index.html");
      }
    });
  }

  // Health endpoint
  app.get("/api/ping", async () => ({ status: "ok" }));

  // API routes
  await app.register(healthRoutes);
  await app.register(flowRoutes);
  await app.register(overviewRoutes);
  await app.register(runRoutes);
  await app.register(reviewRoutes);
  await app.register(artifactRoutes);
  await app.register(lineageRoutes);
  await app.register(computeRoutes);
  await app.register(studioRoutes);
  const dashboardHost = await loadDashboardHost();
  const dashboardServerExtensions = await loadDashboardServerExtensions({
    ...dashboardHost,
  });
  for (const extension of dashboardServerExtensions) {
    await app.register(extension.routes);
  }

  // Graceful shutdown
  const shutdown = async () => {
    await stopWatcher();
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  await app.listen({ host, port });
  console.log(`Dashboard running at http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);

  await startWatcher();

  return app;
}

// Direct execution
const __filename_check = fileURLToPath(import.meta.url);
if (process.argv[1] === __filename_check) {
  createServer();
}
