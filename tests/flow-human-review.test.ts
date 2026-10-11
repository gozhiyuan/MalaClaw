import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkflowDef, StandardStage } from "../src/lib/schema.js";
import { approveFlow, approveAllFlow, respondToApproval, runFlow } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { loadFlowState, saveFlowState, readEvents, promptsDir } from "../src/lib/workflow/state.js";
import { readReviewResponse } from "../src/lib/workflow/human-review.js";
import { clearSchemaCache } from "../src/lib/workflow/json-schema-validator.js";
import { captureReviewSnapshot, assertReviewSnapshotCurrent } from "../src/lib/workflow/review-snapshot.js";

const tempDirs: string[] = [];
async function makeWorkspace(files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-review-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(dir, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf-8");
  }
  return dir;
}

afterEach(async () => {
  clearSchemaCache();
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const reviewWorkflow = (review?: Record<string, unknown>) => WorkflowDef.parse({
  ir_version: 2,
  stages: [
    {
      id: "design",
      owner: "architect",
      outputs: ["reports/design.md"],
      requires_human_approval: true,
      ...(review ? { review } : {}),
    },
    { id: "build", owner: "pm", inputs: ["reports/design.md"], outputs: ["build/out.md"] },
  ],
});

async function pauseAtReview(ws: string, review?: Record<string, unknown>) {
  const state = await runFlow({ workflow: reviewWorkflow(review), workspaceDir: ws, runtime: new DryRunRuntime() });
  expect(state.status).toBe("paused_for_approval");
  return state.pendingApprovals[0];
}

describe("HumanReviewRequest schema", () => {
  it("is optional, so existing approval stages are unchanged", () => {
    const stage = StandardStage.parse({ id: "x", owner: "pm", requires_human_approval: true });
    expect(stage).not.toHaveProperty("review");
  });

  it("rejects unknown keys and unsafe schema paths", () => {
    expect(() => StandardStage.parse({
      id: "x", owner: "pm", review: { question: "ok?", choices: ["a"], typo: 1 },
    })).toThrow();
    expect(() => StandardStage.parse({
      id: "x", owner: "pm", review: { question: "ok?", response_schema_ref: "/etc/passwd" },
    })).toThrow();
  });

  it("requires at least one choice when choices is present", () => {
    expect(() => StandardStage.parse({ id: "x", owner: "pm", review: { question: "q", choices: [] } })).toThrow();
  });
});

describe("review requests on pending approvals", () => {
  it.each(["plain", "typed", "batch"])("rejects %s approval after the queued artifact changed without releasing the gate", async mode => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws);
    await fs.appendFile(path.join(ws, "reports/design.md"), "Changed after review request");
    const operation = mode === "plain" ? approveFlow(ws, approval.id)
      : mode === "batch" ? approveAllFlow(ws) : respondToApproval(ws, approval.id, { outcome: "approve" });
    await expect(operation).rejects.toThrow("changed since the question");
    const state = (await loadFlowState(ws))!;
    expect(state.pendingApprovals).toHaveLength(1);
    expect(state.units.design.approvalGranted).toBe(false);
    expect(await readReviewResponse(ws, approval.id)).toBeNull();
  });

  it("rejects forged response hashes rather than trusting caller metadata", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws);
    await expect(respondToApproval(ws, approval.id, { outcome: "approve",
      reviewed_artifact_hashes: { "reports/design.md": `sha256:${"0".repeat(64)}` } }))
      .rejects.toThrow("do not match the queued revision");
    expect((await loadFlowState(ws))!.pendingApprovals).toHaveLength(1);
  });

  it("does not carry a granted review forward when its bytes change before resume", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws);
    await approveFlow(ws, approval.id);
    await fs.appendFile(path.join(ws, "reports/design.md"), "Changed after approval");
    await expect(runFlow({ workflow: reviewWorkflow(), workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow("no longer matches what was approved");
    expect((await loadFlowState(ws))!.units.build.status).toBe("pending");
  });

  it("requires explicit review after binding a legacy pending question", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws);
    const state = (await loadFlowState(ws))!;
    delete state.pendingApprovals[0].reviewSnapshot;
    await saveFlowState(ws, state);
    await expect(approveFlow(ws, approval.id)).rejects.toThrow("Legacy approval had no revision binding");
    const bound = (await loadFlowState(ws))!;
    expect(bound.pendingApprovals[0].reviewSnapshot).toBeDefined();
    expect(bound.units.design.approvalGranted).toBe(false);
    expect((await approveFlow(ws, approval.id)).units.design.approvalGranted).toBe(true);
  });

  it("requeues a lost post-work approval without repeating successful work", async () => {
    const ws = await makeWorkspace();
    await pauseAtReview(ws);
    const state = (await loadFlowState(ws))!;
    const attempts = state.units.design.attempts;
    state.pendingApprovals = [];
    state.status = "idle";
    await saveFlowState(ws, state);
    const restored = await runFlow({ workflow: reviewWorkflow(), workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(restored.status).toBe("paused_for_approval");
    expect(restored.pendingApprovals[0].reviewSnapshot).toBeDefined();
    expect(restored.units.design.attempts).toBe(attempts);
    expect(restored.units.build.attempts).toBe(0);
  });

  it("binds previously absent related artifacts and newly matching review glob entries", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "Review all details", related_artifacts: ["extra/*.md", "missing.md"] });
    expect(approval.reviewSnapshot!.hashes["missing.md"]).toBeNull();
    await fs.mkdir(path.join(ws, "extra"));
    await fs.writeFile(path.join(ws, "extra/new.md"), "new dependency");
    await expect(approveFlow(ws, approval.id)).rejects.toThrow("changed since the question");
  });

  it("fences another dispatch when an intermediate stage changes approved work in the same run", async () => {
    const ws = await makeWorkspace();
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [
      { id: "design", owner: "architect", outputs: ["reports/design.md"], requires_human_approval: true },
      { id: "change", owner: "architect", outputs: ["reports/design.md"] },
      { id: "build", owner: "pm", inputs: ["reports/design.md"], outputs: ["build/out.md"] },
    ] });
    const paused = await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() });
    await approveFlow(ws, paused.pendingApprovals[0].id);
    await expect(runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() }))
      .rejects.toThrow("no longer matches what was approved");
    expect((await loadFlowState(ws))!.units.build.attempts).toBe(0);
  });

  it("does not read review artifacts through a directory symlink outside the workspace", async () => {
    const ws = await makeWorkspace();
    const outside = await makeWorkspace({ "private.md": "must not be reviewed" });
    await fs.symlink(outside, path.join(ws, "linked"), "dir");
    await expect(captureReviewSnapshot(ws, ["linked/private.md"])).rejects.toThrow("escapes workspace");
  });

  it("records absence but rejects new concrete artifacts and deleted reviewed bytes", async () => {
    const ws = await makeWorkspace({ "present.md": "reviewed" });
    const snapshot = await captureReviewSnapshot(ws, ["present.md", "absent.md"]);
    await fs.writeFile(path.join(ws, "absent.md"), "new");
    await expect(assertReviewSnapshotCurrent(ws, snapshot)).rejects.toThrow("changed since the question");
    await fs.unlink(path.join(ws, "absent.md"));
    await fs.unlink(path.join(ws, "present.md"));
    await expect(assertReviewSnapshotCurrent(ws, snapshot)).rejects.toThrow("changed since the question");
  });

  it("attaches the question and related artifacts to the approval", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, {
      question: "Is the proposed architecture acceptable?",
      choices: ["accept", "revise"],
      related_artifacts: ["inputs/brief.md"],
    });

    expect(approval.request).toMatchObject({
      question: "Is the proposed architecture acceptable?",
      choices: ["accept", "revise"],
    });
    // Related artifacts join the stage outputs so the reviewer sees everything.
    expect(approval.artifacts).toEqual(["reports/design.md", "inputs/brief.md"]);
  });

  it("leaves plain approvals with no request", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws);
    expect(approval.request).toBeUndefined();
    expect(approval.artifacts).toEqual(["reports/design.md"]);
  });
});

describe("respondToApproval", () => {
  it("approve releases the unit and the flow completes", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });

    const { response, artifact } = await respondToApproval(ws, approval.id, {
      outcome: "approve", feedback: "looks right",
    });
    expect(response.outcome).toBe("approve");
    expect(artifact).toBe(path.join("reviews", "responses", `${approval.id}.json`));

    const final = await runFlow({ workflow: reviewWorkflow({ question: "ok?" }), workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(final.status).toBe("completed");
  });

  it("persists an immutable response artifact with reviewed artifact hashes", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });
    await respondToApproval(ws, approval.id, { outcome: "approve" });

    const stored = await readReviewResponse(ws, approval.id);
    expect(stored).toMatchObject({ version: 1, outcome: "approve" });
    expect(stored!.responded_at).toBeTruthy();
    // The design artifact the reviewer was shown is digested for audit.
    expect(stored!.reviewed_artifact_hashes["reports/design.md"]).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("never overwrites a recorded decision when an approval is answered twice", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });

    // A revise re-raises the same approval id, so the second decision must be
    // recorded alongside the first rather than replacing it.
    const first = await respondToApproval(ws, approval.id, { outcome: "revise", feedback: "first pass" });
    await runFlow({ workflow: reviewWorkflow({ question: "ok?" }), workspaceDir: ws, runtime: new DryRunRuntime() });
    const reraised = (await loadFlowState(ws))!.pendingApprovals[0];
    const second = await respondToApproval(ws, reraised.id, { outcome: "approve", feedback: "second pass" });

    expect(second.artifact).not.toBe(first.artifact);
    const original = JSON.parse(await fs.readFile(path.join(ws, first.artifact), "utf-8"));
    expect(original).toMatchObject({ outcome: "revise", feedback: "first pass" });

    // Reads resolve to the latest decision while history stays on disk.
    expect(await readReviewResponse(ws, approval.id)).toMatchObject({ outcome: "approve", feedback: "second pass" });
    const recorded = (await fs.readdir(path.join(ws, "reviews", "responses"))).filter((name) => name.startsWith(approval.id));
    expect(recorded).toHaveLength(2);
  });

  it("revise re-runs the unit with the feedback in its prompt", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });

    await respondToApproval(ws, approval.id, {
      outcome: "revise",
      feedback: "Add an explicit failure-mode section.",
    });

    const state = await loadFlowState(ws);
    expect(state!.units.design).toMatchObject({ status: "pending", attempts: 0 });

    await runFlow({ workflow: reviewWorkflow({ question: "ok?" }), workspaceDir: ws, runtime: new DryRunRuntime() });

    const prompts = await fs.readdir(promptsDir(ws));
    const designPrompts = prompts.filter((p) => p.startsWith("design"));
    const latest = await fs.readFile(path.join(promptsDir(ws), designPrompts.sort().at(-1)!), "utf-8");
    expect(latest).toMatch(/operator_response: revise/);
    expect(latest).toMatch(/Add an explicit failure-mode section\./);
  });

  it("grants exactly one extra round per revise, not a budget reset", async () => {
    // A completed stage has already consumed its round, and max_rounds
    // defaults to 1 — so without an explicit extra round the re-run would be a
    // silent no-op. Equally, a revise must not hand back the stage's whole
    // declared budget.
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });

    await respondToApproval(ws, approval.id, { outcome: "revise", feedback: "again please" });
    let state = await loadFlowState(ws);
    expect(state!.units.design.extraRounds).toBe(1);
    expect(state!.units.design.rounds).toBe(1); // history stays truthful

    await runFlow({ workflow: reviewWorkflow({ question: "ok?" }), workspaceDir: ws, runtime: new DryRunRuntime() });
    state = await loadFlowState(ws);
    expect(state!.units.design.rounds).toBe(2);

    // A second revise grants one more, not another full budget.
    const next = state!.pendingApprovals[0];
    await respondToApproval(ws, next.id, { outcome: "revise", feedback: "once more" });
    expect((await loadFlowState(ws))!.units.design.extraRounds).toBe(2);
  });

  it("reject fails the unit with a durable reason instead of looping", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });

    await respondToApproval(ws, approval.id, { outcome: "reject", feedback: "wrong approach entirely" });

    const state = await loadFlowState(ws);
    expect(state!.units.design.status).toBe("failed");
    expect(state!.units.design.lastError).toMatch(/operator rejected: wrong approach entirely/);
    expect(state!.status).toBe("failed");

    const failures = await fs.readFile(path.join(ws, "reports", "failures.ndjson"), "utf-8");
    expect(failures).toMatch(/"code":"review_rejected"/);
    expect(failures).toMatch(/"failure_class":"operator_state"/);
  });

  it("records the decision on the unit and in the event log", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?", choices: ["accept", "revise"] });
    await respondToApproval(ws, approval.id, { outcome: "approve", choice: "accept" });

    const state = await loadFlowState(ws);
    expect(state!.units.design.reviewResponse).toMatchObject({
      approvalId: approval.id, outcome: "approve", choice: "accept",
    });
    const events = await readEvents(ws);
    expect(events.some((e) => e.type === "review_response_recorded" && e.outcome === "approve")).toBe(true);
  });
});

describe("response validation", () => {
  it("rejects a choice outside the declared set", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?", choices: ["accept", "revise"] });
    await expect(respondToApproval(ws, approval.id, { outcome: "approve", choice: "maybe" }))
      .rejects.toThrow(/choice "maybe" is not one of: accept, revise/);
  });

  it("requires a choice when the request declares one", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?", choices: ["accept"] });
    await expect(respondToApproval(ws, approval.id, { outcome: "approve" }))
      .rejects.toThrow(/requires one of: accept/);
  });

  it("requires feedback on a revise", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });
    await expect(respondToApproval(ws, approval.id, { outcome: "revise" }))
      .rejects.toThrow(/must include feedback/);
  });

  it("validates the structured payload against response_schema_ref", async () => {
    const ws = await makeWorkspace({
      "schemas/review.schema.json": JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["score"],
        additionalProperties: false,
        properties: { score: { type: "integer", minimum: 1, maximum: 5 } },
      }),
    });
    const approval = await pauseAtReview(ws, {
      question: "Rate the design", response_schema_ref: "schemas/review.schema.json",
    });

    await expect(respondToApproval(ws, approval.id, { outcome: "approve", structured: { score: 9 } }))
      .rejects.toThrow(/must be <= 5/);
    await expect(respondToApproval(ws, approval.id, { outcome: "approve" }))
      .rejects.toThrow(/requires a structured response/);

    const { response } = await respondToApproval(ws, approval.id, { outcome: "approve", structured: { score: 4 } });
    expect(response.structured).toEqual({ score: 4 });
  });

  it("leaves no temp files behind after structured validation", async () => {
    const ws = await makeWorkspace({
      "schemas/review.schema.json": JSON.stringify({ type: "object" }),
    });
    const approval = await pauseAtReview(ws, {
      question: "q", response_schema_ref: "schemas/review.schema.json",
    });
    await respondToApproval(ws, approval.id, { outcome: "approve", structured: {} });
    const files = await fs.readdir(path.join(ws, "reviews", "responses"));
    expect(files.filter((f) => f.startsWith(".validate-"))).toEqual([]);
  });

  it("rejects a malformed response body", async () => {
    const ws = await makeWorkspace();
    const approval = await pauseAtReview(ws, { question: "ok?" });
    await expect(respondToApproval(ws, approval.id, { outcome: "maybe" }))
      .rejects.toThrow(/Invalid review response/);
  });

  it("refuses an unknown or unsafe approval id", async () => {
    const ws = await makeWorkspace();
    await pauseAtReview(ws, { question: "ok?" });
    await expect(respondToApproval(ws, "../escape", { outcome: "approve" }))
      .rejects.toThrow(/Unsafe approval id/);
    await expect(respondToApproval(ws, "approve-nope-001", { outcome: "approve" }))
      .rejects.toThrow(/not found/);
  });

  it("refuses to answer a budget gate as if it were a question", async () => {
    // A budget approval authorizes SPEND; it is not a review question, and
    // accepting "feedback" for it would imply a judgement never made.
    const ws = await makeWorkspace();
    const workflow = WorkflowDef.parse({
      ir_version: 2,
      model_tiers: { costly: { runtime: "dry-run", requires_budget_approval: true } },
      stages: [{ id: "spendy", owner: "pm", model_tier: "costly", outputs: ["a.md"] }],
    });
    const state = await runFlow({ workflow, workspaceDir: ws, runtime: new DryRunRuntime() });
    const budget = state.pendingApprovals.find((a) => a.kind === "budget")!;
    expect(budget).toBeDefined();

    await expect(respondToApproval(ws, budget.id, { outcome: "approve" }))
      .rejects.toThrow(/budget gate, not a review question/);
    // The existing boolean path still works for it.
    await expect(approveFlow(ws, budget.id)).resolves.toBeTruthy();
  });
});

describe("supervisor boundary", () => {
  it("never synthesizes or auto-approves a response", async () => {
    // The supervisor may resume and retry, but a human decision must come from
    // a human. Nothing in the engine may write reviews/responses/ on its own.
    const ws = await makeWorkspace();
    await pauseAtReview(ws, { question: "ok?" });

    // Re-running while the approval is pending must not invent an answer.
    const again = await runFlow({ workflow: reviewWorkflow({ question: "ok?" }), workspaceDir: ws, runtime: new DryRunRuntime() });
    expect(again.status).toBe("paused_for_approval");
    expect(again.pendingApprovals).toHaveLength(1);
    await expect(fs.readdir(path.join(ws, "reviews", "responses"))).rejects.toThrow();
  });
});
