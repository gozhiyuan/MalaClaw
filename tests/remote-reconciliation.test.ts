import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow, retryFailedFlow, reopenFlowFrom } from "../src/lib/workflow/engine.js";
import { RemoteJobRuntime } from "../src/lib/workflow/runtimes/remote-job.js";
import { loadFlowState, saveFlowState } from "../src/lib/workflow/state.js";
import { reconcileRemoteSubmission } from "../src/lib/workflow/remote-reconciliation.js";
import { acquireFlowLock, releaseFlowLock } from "../src/lib/workflow/lock.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function failedSubmission() {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-reconcile-"));
  roots.push(workspaceDir);
  const script = `let body='';process.stdin.on('data',c=>body+=c);process.stdin.on('end',()=>{
    const req=JSON.parse(body),fs=require('node:fs');
    if(req.operation==='submit'&&!JSON.parse(fs.readFileSync(require('node:path').join(req.workspace,'.malaclaw/flow/state.json'),'utf8')).units.gpu.remoteSubmissionIntent)
      throw Error('submission intent not durable');
    fs.appendFileSync('operations.txt',req.operation+'\\n');
    if(req.operation==='submit')console.log('receipt lost');
    else { if(req.operation==='collect')fs.writeFileSync('result.json','ok');
      console.log(JSON.stringify({version:1,status:'succeeded',adapter:'provider',job_id:'job-found'})); }
  });`;
  const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner", runtime: "remote-job",
    command: { cmd: process.execPath, args: ["-e", script] }, outputs: ["result.json"], validators: ["required_output_exists"],
    retry: { max_attempts: 3 } }] });
  const state = await runFlow({ workflow, workspaceDir, runtime: new RemoteJobRuntime() });
  expect(state.status).toBe("failed");
  expect(state.units.gpu.remoteSubmissionIntent).toBeDefined();
  return { workspaceDir, workflow, state, intentId: state.units.gpu.remoteSubmissionIntent!.id };
}

it("persists intent before dispatch and blocks blind explicit retry, reset and reopen", async () => {
  const fixture = await failedSubmission();
  await expect(runFlow({ workflow: fixture.workflow, workspaceDir: fixture.workspaceDir, runtime: new RemoteJobRuntime(), reset: true }))
    .rejects.toThrow(/reconcile/);
  await expect(reopenFlowFrom(fixture.workspaceDir, fixture.workflow, "gpu")).rejects.toThrow(/reconcile/);
  await retryFailedFlow(fixture.workspaceDir);
  const stopped = await runFlow({ workflow: fixture.workflow, workspaceDir: fixture.workspaceDir, runtime: new RemoteJobRuntime() });
  expect(stopped.status).toBe("failed");
  expect(stopped.units.gpu.remoteSubmissionIntent?.id).toBe(fixture.intentId);
  expect(await fs.readFile(path.join(fixture.workspaceDir, "operations.txt"), "utf8")).toBe("submit\n");
  await retryFailedFlow(fixture.workspaceDir);
  const simulated = await runFlow({ workflow: fixture.workflow, workspaceDir: fixture.workspaceDir,
    runtime: new RemoteJobRuntime(), simulate: true });
  expect(simulated.status).toBe("failed");
  expect(simulated.units.gpu.remoteSubmissionIntent?.id).toBe(fixture.intentId);
});

it("reconciles a found job without accepting outputs or bypassing the normal retry", async () => {
  const { workspaceDir, workflow, intentId } = await failedSubmission();
  const state = await reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "job_found", adapter: "provider", jobId: "job-found" }, "Checked provider job history");
  expect(state.status).toBe("failed");
  expect(state.units.gpu.status).toBe("failed");
  expect(state.units.gpu.remoteSubmissionIntent).toBeUndefined();
  expect(state.units.gpu.approvalGranted).toBe(false);
  await expect(fs.stat(path.join(workspaceDir, "result.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await retryFailedFlow(workspaceDir);
  expect((await runFlow({ workflow, workspaceDir, runtime: new RemoteJobRuntime() })).status).toBe("completed");
  expect(await fs.readFile(path.join(workspaceDir, "operations.txt"), "utf8")).toBe("submit\nstatus\ncollect\n");
});

it("allows a new submission only after explicit not-submitted reconciliation", async () => {
  const { workspaceDir, workflow, intentId } = await failedSubmission();
  await reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, "Provider established no submission");
  await retryFailedFlow(workspaceDir);
  const next = await runFlow({ workflow, workspaceDir, runtime: new RemoteJobRuntime() });
  expect(next.units.gpu.remoteSubmissionIntent?.id).not.toBe(intentId);
  expect(await fs.readFile(path.join(workspaceDir, "operations.txt"), "utf8")).toBe("submit\nsubmit\n");
});

it("rejects stale intent identities and empty inspection reasons without mutations", async () => {
  const { workspaceDir, intentId } = await failedSubmission();
  await expect(reconcileRemoteSubmission(workspaceDir, "gpu", "other-intent", { outcome: "not_submitted" }, "Checked"))
    .rejects.toThrow(/intent changed/);
  await expect(reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, " "))
    .rejects.toThrow();
  expect((await loadFlowState(workspaceDir))?.units.gpu.remoteSubmissionIntent?.id).toBe(intentId);
});

it("replays matching decisions but rejects contradictory decisions and does not record rationale text", async () => {
  const { workspaceDir, intentId } = await failedSubmission();
  const before = await reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, "private inspection rationale");
  const replay = await reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, "private inspection rationale");
  expect(replay.generation).toBe(before.generation);
  expect(replay.units.gpu.remoteReconciliations).toHaveLength(1);
  expect(JSON.stringify(replay)).not.toContain("private inspection rationale");
  await expect(reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "job_found", adapter: "provider", jobId: "job-found" }, "private inspection rationale"))
    .rejects.toThrow(/different decision/);
});

it("refuses reconciliation while a coordinator owns the run", async () => {
  const { workspaceDir, intentId } = await failedSubmission();
  const lock = await acquireFlowLock(workspaceDir, "test-coordinator");
  try {
    await expect(reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, "Checked"))
      .rejects.toThrow();
  } finally { await releaseFlowLock(workspaceDir, lock); }
  expect((await loadFlowState(workspaceDir))?.units.gpu.remoteSubmissionIntent?.id).toBe(intentId);
});

it("does not treat an orphan's running status as permission to reconcile", async () => {
  const { workspaceDir, state, intentId } = await failedSubmission();
  state.status = "running";
  await saveFlowState(workspaceDir, state);
  await expect(reconcileRemoteSubmission(workspaceDir, "gpu", intentId, { outcome: "not_submitted" }, "Checked"))
    .rejects.toThrow(/Recover or stop/);
});
