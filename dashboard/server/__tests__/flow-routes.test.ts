import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "../index.js";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
let ws: string;
let programWs: string;
let writingWs: string;

const state = {
  version: 1,
  workflowHash: "abcd1234abcd1234",
  status: "paused_for_approval",
  units: {
    outline: {
      status: "succeeded", attempts: 1, rounds: 1,
      lastOutcome: "success", requestedRuntime: "codex", actualRuntime: "codex",
      requestedModel: "gpt-5.6-terra", actualModel: "gpt-5.6-terra",
      requestedModelReasoningEffort: "high", actualModelReasoningEffort: "high",
      approvalGranted: false,
    },
    draft: { status: "pending", attempts: 0, rounds: 0, approvalGranted: false },
    quality_loop: { status: "running", attempts: 0, rounds: 1, approvalGranted: false },
    "quality_loop-r1-review": { status: "succeeded", attempts: 1, rounds: 0, approvalGranted: false },
    dispatch_repairs: { status: "succeeded", attempts: 1, rounds: 0, approvalGranted: false },
    triage: { status: "pending", attempts: 0, rounds: 0, approvalGranted: false },
  },
  pendingApprovals: [
    { id: "approve-outline-001", stageId: "outline", artifacts: ["outline.md"] },
  ],
  foreachItems: {},
  updatedAt: new Date().toISOString(),
};

beforeAll(async () => {
  ws = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-flow-route-"));
  const flowDir = path.join(ws, ".malaclaw", "flow");
  await fs.mkdir(path.join(flowDir, "logs"), { recursive: true });
  await fs.mkdir(path.join(flowDir, "prompts"), { recursive: true });
  await fs.mkdir(path.join(ws, "reports"), { recursive: true });
  await fs.writeFile(path.join(flowDir, "state.json"), JSON.stringify(state), "utf-8");
  await fs.writeFile(
    path.join(flowDir, "events.jsonl"),
    [
      JSON.stringify({ ts: "2026-07-08T00:00:00Z", type: "unit_started", key: "outline" }),
      JSON.stringify({ ts: "2026-07-08T00:01:00Z", type: "unit_succeeded", key: "outline", usage: { total_tokens: 1200 } }),
      JSON.stringify({ ts: "2026-07-08T00:02:00Z", type: "unit_succeeded", key: "quality_loop-r1-review", usage: { total_tokens: 500 } }),
    ].join("\n") + "\n",
    "utf-8",
  );
  await fs.writeFile(path.join(flowDir, "logs", "outline-attempt1.log"), "worker output here", "utf-8");
  await fs.writeFile(path.join(flowDir, "prompts", "outline-attempt1.md"), "# contract", "utf-8");
  await fs.writeFile(path.join(ws, "reports", "outline-blocker.md"), "# Blocker: outline", "utf-8");
  await fs.writeFile(path.join(ws, "outline.md"), "# Outline", "utf-8");
  await fs.writeFile(path.join(ws, "reports", "metrics.json"), JSON.stringify({ review_score: 6.8 }), "utf-8");
  await fs.writeFile(
    path.join(ws, "malaclaw.yaml"),
    [
      "version: 1",
      "project:",
      "  id: flow-fixture",
      "  name: flow-fixture",
      "workflow:",
      "  ir_version: 2",
      "  tool_catalog:",
      "    - id: expand_research",
      "      owner: researcher",
      "      outputs: [research/expansion.jsonl]",
      "    - id: fix_citations",
      "      owner: editor",
      "      outputs: [reports/citation-fixes.json]",
      "  stages:",
      "    - id: outline",
      "      owner: pm",
      "      outputs: [outline.md]",
      // A top-level dispatch stage: it has neither `stages` nor `steps`, so a
      // naive projection mislabels it "standard".
      "    - id: triage",
      "      type: action_dispatch",
      "      owner: pm",
      "      plan_path: plans/triage-plan.json",
      "      outputs: [reports/triage-dispatch.json]",
      "      max_actions: 3",
      "    - id: quality_loop",
      "      type: loop",
      "      max_rounds: 5",
      "      stop_when: review_score >= 8.0",
      "      stages:",
      "        - id: review",
      "          owner: reviewer",
      "          outputs: [reviews/review.md]",
      // The common real shape: a dispatch nested inside a quality loop.
      "        - id: dispatch_repairs",
      "          type: action_dispatch",
      "          owner: pm",
      "          plan_path: plans/repair-plan.json",
      "          outputs: [reports/action-dispatch.json]",
      "          max_actions: 4",
      "          allowed_actions: [expand_research, fix_citations]",
      "",
    ].join("\n"),
    "utf-8",
  );
  // The engine's own dispatch record for the nested stage.
  await fs.mkdir(path.join(ws, "plans"), { recursive: true });
  await fs.writeFile(path.join(ws, "plans", "repair-plan.json"), JSON.stringify({ version: 1, actions: [] }), "utf-8");
  await fs.writeFile(
    path.join(ws, "reports", "action-dispatch.json"),
    JSON.stringify({
      version: 1,
      status: "completed",
      plan_path: "plans/repair-plan.json",
      executions: [
        { id: "a1", tool: "expand_research", status: "succeeded", rationale: "corpus too thin", finding_ids: ["f1", "f2"] },
        { id: "a2", tool: "fix_citations", status: "succeeded", rationale: "two unsupported claims", finding_ids: ["f3"], reused: true },
      ],
    }),
    "utf-8",
  );
  programWs = await fs.mkdtemp(path.join(os.tmpdir(), "maliang-program-route-"));
  writingWs = path.join(programWs, "writing");
  await fs.cp(ws, writingWs, { recursive: true });
  await fs.writeFile(
    path.join(programWs, "maliang.yaml"),
    [
      "version: 1",
      "project:",
      "  id: fixture-program",
      "components:",
      "  writing:",
      "    workspace: writing",
      "",
    ].join("\n"),
    "utf-8",
  );
  app = await createServer({ port: 0 });
});

afterAll(async () => {
  await app.close();
  await fs.rm(ws, { recursive: true, force: true });
  await fs.rm(programWs, { recursive: true, force: true });
});

describe("flow routes", () => {
  it("GET /api/flow returns state, usage, files, blockers, events", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(ws)}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.state.status).toBe("paused_for_approval");
    expect(body.state.units.outline.status).toBe("succeeded");
    expect(body.usage.totalTokens).toBe(1700);
    expect(body.usage.unitsWithUsage).toBe(2);
    expect(body.files.logs).toContain("outline-attempt1.log");
    expect(body.files.prompts).toContain("outline-attempt1.md");
    expect(body.blockers[0].file).toBe("reports/outline-blocker.md");
    expect(body.events.at(-1).type).toBe("unit_succeeded");
  });

  it("GET /api/flow resolves a MrMaLiang program workspace to its writing component", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(programWs)}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.requestedDir).toBe(programWs);
    expect(body.dir).toBe(writingWs);
    expect(body.state.status).toBe("paused_for_approval");
  });

  it("GET /api/flow reports loop views and per-unit usage", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(ws)}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.loops).toHaveLength(1);
    expect(body.loops[0]).toMatchObject({
      id: "quality_loop",
      maxRounds: 5,
      stopWhen: "review_score >= 8.0",
      rounds: 1,
      status: "running",
      current: 6.8,
    });
    expect(body.usageByUnit["quality_loop-r1-review"].totalTokens).toBe(500);
    expect(body.stages.find((s: { id: string }) => s.id === "quality_loop").type).toBe("loop");
  });

  it("GET /api/flow types an action_dispatch stage as action_dispatch, not standard", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(ws)}` });
    const body = res.json();
    const triage = body.stages.find((s: { id: string }) => s.id === "triage");
    expect(triage.type).toBe("action_dispatch");
    // Existing kinds must keep their projection.
    expect(body.stages.find((s: { id: string }) => s.id === "outline").type).toBe("standard");
    expect(body.stages.find((s: { id: string }) => s.id === "quality_loop").type).toBe("loop");
  });

  it("GET /api/flow reports dispatch plans and selected actions", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(ws)}` });
    const body = res.json();

    const ids = body.dispatches.map((d: { id: string }) => d.id).sort();
    // Includes the dispatch nested inside quality_loop, not just top-level ones.
    expect(ids).toEqual(["dispatch_repairs", "triage"]);

    const nested = body.dispatches.find((d: { id: string }) => d.id === "dispatch_repairs");
    expect(nested).toMatchObject({
      parentId: "quality_loop",
      planPath: "plans/repair-plan.json",
      planExists: true,
      maxActions: 4,
      allowedActions: ["expand_research", "fix_citations"],
      status: "succeeded",
      reportStatus: "completed",
      reportPath: "reports/action-dispatch.json",
    });
    expect(nested.executions).toEqual([
      { id: "a1", tool: "expand_research", status: "succeeded", rationale: "corpus too thin", findingIds: ["f1", "f2"] },
      { id: "a2", tool: "fix_citations", status: "succeeded", rationale: "two unsupported claims", findingIds: ["f3"], reused: true },
    ]);
  });

  it("GET /api/flow tolerates a dispatch stage with no plan or report yet", async () => {
    const res = await app.inject({ method: "GET", url: `/api/flow?dir=${encodeURIComponent(ws)}` });
    const body = res.json();
    const triage = body.dispatches.find((d: { id: string }) => d.id === "triage");
    expect(triage).toMatchObject({
      planPath: "plans/triage-plan.json",
      planExists: false,
      status: "pending",
      executions: [],
    });
    expect(triage.reportStatus).toBeUndefined();
    expect(triage.parentId).toBeUndefined();
  });

  it("GET /api/flow rejects relative dirs", async () => {
    const res = await app.inject({ method: "GET", url: "/api/flow?dir=../etc" });
    expect(res.statusCode).toBe(400);
  });

  it("GET /api/flow/file serves log tails and refuses traversal", async () => {
    const ok = await app.inject({
      method: "GET",
      url: `/api/flow/file?dir=${encodeURIComponent(ws)}&kind=logs&name=outline-attempt1.log`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().content).toContain("worker output");

    const evil = await app.inject({
      method: "GET",
      url: `/api/flow/file?dir=${encodeURIComponent(ws)}&kind=logs&name=${encodeURIComponent("../../../malaclaw.yaml")}`,
    });
    expect(evil.statusCode).toBe(400);
  });

  it("POST /api/flow/approve binds legacy review first, then grants an explicitly repeated decision", async () => {
    const legacy = await app.inject({
      method: "POST",
      url: "/api/flow/approve",
      payload: { dir: ws, approvalId: "approve-outline-001" },
    });
    expect(legacy.statusCode).toBe(400);
    expect(legacy.body).toContain("Legacy approval had no revision binding");
    const bound = JSON.parse(await fs.readFile(path.join(ws, ".malaclaw/flow/state.json"), "utf8"));
    expect(bound.pendingApprovals[0].reviewSnapshot.hashes["outline.md"]).toMatch(/^sha256:/);
    expect(bound.units.outline.approvalGranted).toBe(false);
    const res = await app.inject({
      method: "POST",
      url: "/api/flow/approve",
      payload: { dir: ws, approvalId: "approve-outline-001" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().state.pendingApprovals).toHaveLength(0);
  });

  it("POST /api/flow/approve rejects unknown approval ids", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/flow/approve",
      payload: { dir: ws, approvalId: "nope" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST /api/flow/pause, resume, and confirmed cancel expose operator controls", async () => {
    const paused = await app.inject({ method: "POST", url: "/api/flow/pause", payload: { dir: ws } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().state.status).toBe("paused_by_operator");

    const resumed = await app.inject({ method: "POST", url: "/api/flow/resume", payload: { dir: ws } });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json().state.status).toBe("idle");

    const unconfirmed = await app.inject({ method: "POST", url: "/api/flow/cancel", payload: { dir: ws } });
    expect(unconfirmed.statusCode).toBe(400);
    const cancelled = await app.inject({ method: "POST", url: "/api/flow/cancel", payload: { dir: ws, confirmed: true } });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().state.status).toBe("cancelled");
  });
});
