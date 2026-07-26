import { describe, it, expect } from "vitest";
import { createAuthHook, requestCarriesDashboardToken } from "../middleware/auth.js";

describe("auth middleware", () => {
  it("returns null hook when no token configured", () => {
    const hook = createAuthHook(undefined);
    expect(hook).toBeNull();
  });

  it("returns a hook function when token is set", () => {
    const hook = createAuthHook("secret");
    expect(typeof hook).toBe("function");
  });

  it("returns null for empty string token", () => {
    const hook = createAuthHook("");
    expect(hook).toBeNull();
  });

  it("requires the configured token for the event stream", () => {
    expect(requestCarriesDashboardToken({ headers: {}, url: "/ws" } as any, "secret")).toBe(false);
    expect(requestCarriesDashboardToken({ headers: { authorization: "Bearer secret" }, url: "/ws" } as any, "secret")).toBe(true);
    expect(requestCarriesDashboardToken({ headers: {}, url: "/ws?token=secret" } as any, "secret")).toBe(true);
    expect(requestCarriesDashboardToken({ headers: {}, url: "/api/runs?token=secret" } as any, "secret")).toBe(false);
  });
});
