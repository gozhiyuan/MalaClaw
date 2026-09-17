import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { createServer } from "../index.js";
import { configureDashboardProject } from "../services/project-registry.js";
import { listRuns } from "../services/run-reader.js";
import { compareBuilds, type BuildIdentity } from "../../../dist/lib/build-identity.js";
import { resetCliBuildIdentity, setCliBuildIdentity } from "../routes/health.js";

/**
 * The dashboard must degrade honestly.
 *
 * Two separate defects are covered here. One workspace with unreadable state
 * used to reject the whole `/api/runs` request, so the person saw "Could not
 * load runs" for every project they had. And the dashboard bundles its own
 * copy of the engine modules, so a stale copy answered questions about runs a
 * newer CLI had written, with no way to tell.
 */

let app: FastifyInstance;
let ws: string;

const manifest = [
  "version: 1",
  "project:",
  "  id: health-fixture",
  "  name: health-fixture",
  "workflow:",
  "  ir_version: 2",
  "  stages:",
  "    - id: outline",
  "      owner: pm",
  "      outputs: [outline.md]",
].join("\n");

beforeAll(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-health-"));
  await fs.mkdir(path.join(ws, ".malaclaw", "flow"), { recursive: true });
  await fs.writeFile(path.join(ws, "malaclaw.yaml"), manifest, "utf-8");
  configureDashboardProject(ws);
  app = await createServer({ port: 0, projectDir: ws });
});

afterAll(async () => {
  await app?.close();
  await fs.rm(ws, { recursive: true, force: true });
});

describe("GET /api/health identity resolution", () => {
  it("compares against the HOST's identity, not its own bundled copy", async () => {
    // The defect: `currentBuildIdentity()` resolves relative to the calling
    // module, and inside the compiled dashboard that is the COPIED runtime —
    // so both sides of the comparison read the dashboard's own stamp and
    // every mismatch was reported as agreement.
    const foreign: BuildIdentity = {
      version: "0.0.1-not-this-build", irVersion: 2, supportedIrVersions: [2],
      runtimeDigest: "f".repeat(64), builtAt: "2020-01-01T00:00:00.000Z",
    };
    setCliBuildIdentity(foreign);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/health" })).json() as {
        ok: boolean; cli: BuildIdentity | null; cliIdentitySource: string;
        problems: Array<{ code: string }>;
      };

      expect(body.cliIdentitySource).toBe("host");
      expect(body.cli?.version).toBe("0.0.1-not-this-build");
      // A deliberately different CLI build MUST be reported as a mismatch.
      expect(body.ok).toBe(false);
      expect(body.problems.map((problem) => problem.code)).toContain("runtime_mismatch");
    } finally {
      resetCliBuildIdentity();
    }
  });

  it("agrees only when the host identity genuinely matches", async () => {
    const bundled = (await app.inject({ method: "GET", url: "/api/health" })).json() as { dashboard: BuildIdentity | null };
    if (!bundled.dashboard) return; // dashboard not built in this checkout
    setCliBuildIdentity(bundled.dashboard);
    try {
      const body = (await app.inject({ method: "GET", url: "/api/health" })).json() as { ok: boolean };
      expect(body.ok).toBe(true);
    } finally {
      resetCliBuildIdentity();
    }
  });

  it("says where the CLI identity came from when no host injected one", async () => {
    resetCliBuildIdentity();
    const body = (await app.inject({ method: "GET", url: "/api/health" })).json() as { cliIdentitySource: string };

    // Falling back to the sibling CLI build is legitimate; silently comparing
    // the dashboard against itself is not, so the source is always reported.
    expect(body.cliIdentitySource).toBe("sibling_dist");
  });
});

describe("GET /api/health", () => {
  it("reports version, build identity and the IR revisions this build supports", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      ok: boolean; supportedIrVersions: number[];
      cli: BuildIdentity | null; dashboard: BuildIdentity | null;
      problems: Array<{ code: string; action: string }>;
    };
    expect(body.supportedIrVersions).toContain(2);
    // Whether the two builds agree depends on whether the dashboard has been
    // rebuilt in this checkout; what must always hold is that a disagreement
    // is REPORTED with something to do about it, not silently tolerated.
    expect(body.ok).toBe(body.problems.length === 0);
    for (const problem of body.problems) expect(problem.action.length).toBeGreaterThan(10);
  });

  it("answers even when the builds disagree, so the explanation is reachable", async () => {
    // A health endpoint that 500s on an unhealthy build tells the person
    // nothing; the page has to render in order to show them the reason.
    const response = await app.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
  });
});

describe("build compatibility", () => {
  const base: BuildIdentity = {
    version: "3.0.1", irVersion: 2, supportedIrVersions: [2],
    runtimeDigest: "a".repeat(64), builtAt: "2026-09-16T00:00:00.000Z",
  };

  it("accepts two identical builds", () => {
    expect(compareBuilds(base, { ...base })).toEqual([]);
  });

  it("names a stale runtime copy and what to run", () => {
    const problems = compareBuilds(base, { ...base, runtimeDigest: "b".repeat(64) });

    expect(problems.map((problem) => problem.code)).toEqual(["runtime_mismatch"]);
    expect(problems[0]?.action).toContain("npm run build --prefix dashboard");
    // Execution must not be presented as blocked by a dashboard problem.
    expect(problems[0]?.action).toContain("malaclaw flow status");
  });

  it("names a version skew separately from a runtime digest skew", () => {
    const problems = compareBuilds(base, { ...base, version: "2.9.0", runtimeDigest: "c".repeat(64) });

    expect(problems.map((problem) => problem.code)).toEqual(["version_mismatch", "runtime_mismatch"]);
  });

  it("refuses an unsupported IR revision", () => {
    const problems = compareBuilds(base, { ...base, irVersion: 99 });

    expect(problems.map((problem) => problem.code)).toContain("unsupported_ir");
  });

  it("treats a missing build stamp as a problem rather than as agreement", () => {
    expect(compareBuilds(base, undefined).map((problem) => problem.code)).toEqual(["missing_build_info"]);
    expect(compareBuilds(undefined, base).map((problem) => problem.code)).toEqual(["missing_build_info"]);
  });
});

describe("run listing isolation", () => {
  it("lists an unreadable run instead of failing the whole request", async () => {
    await fs.writeFile(path.join(ws, ".malaclaw", "flow", "state.json"), "{ this is not json", "utf-8");

    const runs = await listRuns();

    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("unreadable");
    expect(runs[0]?.unreadable?.code).toBe("state_unreadable");
    // It says where to look and that the rest of the system is unaffected.
    expect(runs[0]?.unreadable?.action).toContain("state.json");
    expect(runs[0]?.unreadable?.action).toContain("Other runs are unaffected");
  });

  it("serves the listing over HTTP with the bad run marked, not omitted", async () => {
    const response = await app.inject({ method: "GET", url: "/api/runs" });

    expect(response.statusCode).toBe(200);
    const runs = response.json() as Array<{ id: string; status: string; unreadable?: { message: string } }>;
    expect(runs.map((run) => run.id)).toContain("health-fixture");
    expect(runs.find((run) => run.id === "health-fixture")?.status).toBe("unreadable");
  });

  it("recovers once the state is readable again", async () => {
    await fs.writeFile(path.join(ws, ".malaclaw", "flow", "state.json"), JSON.stringify({
      version: 1, workflowHash: "abcd1234abcd1234", status: "idle",
      units: { outline: { status: "pending", attempts: 0, rounds: 0, approvalGranted: false } },
      pendingApprovals: [], foreachItems: {}, updatedAt: new Date().toISOString(),
    }), "utf-8");

    const runs = await listRuns();

    expect(runs[0]?.status).toBe("idle");
    expect(runs[0]?.unreadable).toBeUndefined();
  });
});
