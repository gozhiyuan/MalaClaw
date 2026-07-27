import type { FastifyRequest, FastifyReply, HookHandlerDoneFunction } from "fastify";

/**
 * API clients use a bearer token. Browsers cannot attach arbitrary headers to
 * a WebSocket upgrade, so the dashboard client sends the same token as the
 * `token` query parameter for that one request. Keep this exception scoped to
 * `/ws`: accepting query tokens for ordinary API routes would leak credentials
 * through routine request URLs and server logs.
 */
export function requestCarriesDashboardToken(request: Pick<FastifyRequest, "headers" | "url">, token: string): boolean {
  if (request.headers.authorization === `Bearer ${token}`) return true;
  if (!request.url.startsWith("/ws")) return false;
  try {
    return new URL(request.url, "http://dashboard.local").searchParams.get("token") === token;
  } catch {
    return false;
  }
}

export function createAuthHook(token: string | undefined) {
  if (!token) return null;
  return function authHook(request: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction) {
    const isApi = request.url.startsWith("/api/");
    const isWebSocket = request.url.startsWith("/ws");
    // Static application assets do not carry workspace data. The API and the
    // event stream do, and must use the same configured credential.
    if (!isApi && !isWebSocket) {
      return done();
    }
    // Skip ping endpoint
    if (request.url === "/api/ping") {
      return done();
    }
    if (requestCarriesDashboardToken(request, token)) {
      return done();
    }
    reply.status(401).send({ error: "Unauthorized", code: "AUTH_REQUIRED", details: {} });
  };
}
