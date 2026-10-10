import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RemoteJobRuntime } from "../src/lib/workflow/runtimes/remote-job.js";
import type { StageRunRequest } from "../src/lib/workflow/runtimes/base.js";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow, retryFailedFlow } from "../src/lib/workflow/engine.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

async function request(script: string): Promise<StageRunRequest> {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-remote-receipt-"));
  roots.push(workspaceDir);
  return { workspaceDir, unitKey: "gpu", owner: "runner", instructions: "", outputs: ["results.json"], timeoutMs: 5_000,
    command: { cmd: process.execPath, args: ["-e", script] } };
}
const receipt = { version: 1, status: "succeeded", job_id: "job-1", adapter: "fake" };
const prior = { adapter: "fake", jobId: "job-1", status: "running" as const, submittedAt: "2026-01-01T00:00:00Z" };
const respond = (value: unknown) => `console.log(${JSON.stringify(JSON.stringify(value))})`;
const adapter = (body: string) => `let body='';process.stdin.on('data',c=>body+=c);process.stdin.on('end',()=>{const req=JSON.parse(body);${body}})`;
async function runChild(args: string[], cwd?: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, output }));
  });
}

describe("RemoteJobRuntime", () => {
  it("awaits durable persistence before collection", async () => {
    const req = await request(adapter(`if(req.operation==='collect')require('node:fs').writeFileSync('results.json','ok');${respond(receipt)}`));
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let saves = 0;
    req.persistRemoteJob = async handle => {
      expect(handle.jobId).toBe("job-1");
      if (++saves === 1) { entered(); await barrier; }
    };
    const running = new RemoteJobRuntime().runStage(req);
    await enteredPromise;
    try { await expect(fs.stat(path.join(req.workspaceDir, "results.json"))).rejects.toMatchObject({ code: "ENOENT" }); }
    finally { release(); }
    expect((await running).outcome).toBe("success");
    expect(saves).toBe(2);
  });

  it("does not collect if handle persistence fails", async () => {
    const req = await request(adapter(`if(req.operation==='collect')require('node:fs').writeFileSync('results.json','wrong');${respond(receipt)}`));
    req.persistRemoteJob = async () => { throw new Error("disk unavailable"); };
    const result = await new RemoteJobRuntime().runStage(req);
    expect(result.failure).toMatchObject({ code: "remote_receipt_unpersisted", retryable: false });
    expect(result.remoteJob?.jobId).toBe("job-1");
    await expect(fs.stat(path.join(req.workspaceDir, "results.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { ...receipt, job_id: "other-job" }, { ...receipt, adapter: "other-provider" },
  ])("rejects status identity changes: %j", async response => {
    const req = await request(respond(response));
    req.remoteJob = prior;
    const result = await new RemoteJobRuntime().runStage(req);
    expect(result.failure).toMatchObject({ code: "remote_identity_mismatch", retryable: false });
    expect(result.remoteJob).toEqual(prior);
  });

  it("rejects collection identity changes without replacing the submitted job", async () => {
    const req = await request(adapter(`console.log(JSON.stringify({...${JSON.stringify(receipt)},job_id:req.operation==='collect'?'other-job':'job-1'}));`));
    const result = await new RemoteJobRuntime().runStage(req);
    expect(result.failure).toMatchObject({ code: "remote_identity_mismatch", retryable: false });
    expect(result.remoteJob?.jobId).toBe("job-1");
    expect(result.producedFiles).toEqual([]);
  });

  it.each([
    { ...receipt, job_id: "" }, { ...receipt, version: 2 }, { ...receipt, status: "unknown" },
    { ...receipt, retry_after_seconds: -1 }, { ...receipt, retry_after_seconds: "30" },
  ])("rejects malformed receipts: %j", async response => {
    const result = await new RemoteJobRuntime().runStage(await request(respond(response)));
    expect(result.failure).toMatchObject({ code: "invalid_remote_receipt", retryable: false });
  });

  it("rejects multiple receipts instead of selecting a convenient one", async () => {
    const result = await new RemoteJobRuntime().runStage(await request(`${respond(receipt)};${respond({ ...receipt, job_id: "job-2" })}`));
    expect(result.failure?.code).toBe("invalid_remote_receipt");
  });

  it("bounds a provider's polling delay to the supported timer range", async () => {
    const result = await new RemoteJobRuntime().runStage(await request(respond({ ...receipt, status: "running", retry_after_seconds: 1e100 })));
    expect(result.retryAfterMs).toBe(2_147_483_647);
  });

  it("stops automatic retry when submit times out without a receipt", async () => {
    const req = await request("setInterval(()=>{},1000)");
    req.timeoutMs = 300;
    const result = await new RemoteJobRuntime().runStage(req);
    expect(result.failure).toMatchObject({ code: "remote_submit_uncertain", retryable: false });
    expect(result.remoteJob).toBeUndefined();
  });

  it("retains and saves a receipt emitted before submit times out", async () => {
    const req = await request(`${respond({ ...receipt, status: "running" })};setInterval(()=>{},1000)`);
    req.timeoutMs = 700;
    const handles: string[] = [];
    req.persistRemoteJob = async handle => { handles.push(handle.jobId); };
    const result = await new RemoteJobRuntime().runStage(req);
    expect(result.outcome).toBe("timeout");
    expect(result.remoteJob?.jobId).toBe("job-1");
    expect(handles).toEqual(["job-1"]);
  });

  it("public engine saves the submitted handle before collecting artifacts", async () => {
    const req = await request(adapter(`
      const fs=require('node:fs');
      if(req.operation==='collect'){
        const state=JSON.parse(fs.readFileSync(require('node:path').join(req.workspace,'.malaclaw/flow/state.json'),'utf8'));
        if(state.units.gpu.remoteJob?.jobId!=='job-1')throw Error('handle not durable');
        fs.writeFileSync('results.json','ok');
      }
      ${respond(receipt)};
    `));
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner",
      runtime: "remote-job", command: req.command, outputs: ["results.json"], validators: ["required_output_exists"] }] });
    const state = await runFlow({ workflow, workspaceDir: req.workspaceDir, runtime: new RemoteJobRuntime() });
    expect(state.status).toBe("completed");
    expect(state.units.gpu.remoteJob?.jobId).toBe("job-1");
    expect(await fs.readFile(path.join(req.workspaceDir, "results.json"), "utf8")).toBe("ok");
  });

  it("public engine resumes a pending job by status, not a second submission", async () => {
    const req = await request(adapter(`
      const fs=require('node:fs');
      fs.appendFileSync('operations.txt',req.operation+'\\n');
      if(req.operation==='collect')fs.writeFileSync('results.json','ok');
      console.log(JSON.stringify({...${JSON.stringify(receipt)},status:req.operation==='submit'?'running':'succeeded',retry_after_seconds:1}));
    `));
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner", runtime: "remote-job",
      command: req.command, outputs: ["results.json"], validators: ["required_output_exists"] }] });
    const first = await runFlow({ workflow, workspaceDir: req.workspaceDir, runtime: new RemoteJobRuntime() });
    expect(first.status).toBe("paused_blocker");
    expect(first.units.gpu.remoteJob?.jobId).toBe("job-1");
    // The persisted provider delay is respected by the scheduler on restart.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    const completed = await runFlow({ workflow, workspaceDir: req.workspaceDir, runtime: new RemoteJobRuntime() });
    expect(completed.status).toBe("completed");
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\nstatus\ncollect\n");
  });

  it("public engine does not retry an ambiguous submission despite retry capacity", async () => {
    const req = await request(`require('node:fs').appendFileSync('operations.txt','submit\\n');console.log('no receipt')`);
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner", runtime: "remote-job",
      command: req.command, outputs: ["results.json"], retry: { max_attempts: 3 } }] });
    const state = await runFlow({ workflow, workspaceDir: req.workspaceDir, runtime: new RemoteJobRuntime() });
    expect(state.status).toBe("failed");
    expect(state.units.gpu.attempts).toBe(1);
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\n");
  });

  it("survives a real coordinator kill after receipt persistence without resubmitting", async () => {
    const req = await request(adapter(`
      const fs=require('node:fs');
      fs.appendFileSync('operations.txt',req.operation+'\\n');
      if(req.operation==='collect')fs.writeFileSync('results.json','ok');
      ${respond(receipt)};
    `));
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner", runtime: "remote-job",
      command: req.command, outputs: ["results.json"], validators: ["required_output_exists"] }] });
    const engineUrl = pathToFileURL(fileURLToPath(new URL("../dist/lib/workflow/engine.js", import.meta.url))).href;
    const args = [fileURLToPath(new URL("./fixtures/remote-job-crash.mjs", import.meta.url)), engineUrl,
      req.workspaceDir, JSON.stringify(workflow)];
    const exit = await runChild(args);
    expect(exit, exit.output).toMatchObject({ code: null, signal: "SIGKILL" });
    const state = JSON.parse(await fs.readFile(path.join(req.workspaceDir, ".malaclaw/flow/state.json"), "utf8"));
    expect(state.units.gpu.remoteJob?.jobId).toBe("job-1");
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\n");
    const resumed = await runChild([...args, "resume"]);
    expect(resumed, resumed.output).toMatchObject({ code: 0, signal: null });
    expect(resumed.output).toContain("completed");
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\nstatus\ncollect\n");
  });

  it("retains unknown submission across a real kill and reconciles via the public CLI", async () => {
    const req = await request(adapter(`
      const fs=require('node:fs');fs.appendFileSync('operations.txt',req.operation+'\\n');
      if(req.operation==='submit')console.log('provider processed; receipt lost');
      else { if(req.operation==='collect')fs.writeFileSync('results.json','ok');${respond(receipt)}; }
    `));
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "gpu", owner: "runner", runtime: "remote-job",
      command: req.command, outputs: ["results.json"], validators: ["required_output_exists"] }] });
    const args = [fileURLToPath(new URL("./fixtures/remote-job-crash.mjs", import.meta.url)),
      new URL("../dist/lib/workflow/engine.js", import.meta.url).href, req.workspaceDir, JSON.stringify(workflow)];
    const killed = await runChild([...args, "unknown"]);
    expect(killed, killed.output).toMatchObject({ code: null, signal: "SIGKILL" });
    const blocked = await runChild([...args, "resume-uncertain"]);
    expect(blocked, blocked.output).toMatchObject({ code: 0, signal: null });
    const state = JSON.parse(await fs.readFile(path.join(req.workspaceDir, ".malaclaw/flow/state.json"), "utf8"));
    expect(state.units.gpu.remoteJob).toBeUndefined();
    const intentId = state.units.gpu.remoteSubmissionIntent.id;
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\n");
    const reconciled = await runChild([fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "flow", "reconcile-remote", "gpu",
      "--intent", intentId, "--job-id", "job-1", "--adapter", "fake", "--reason", "Checked provider history", "--yes"], req.workspaceDir);
    expect(reconciled, reconciled.output).toMatchObject({ code: 0, signal: null });
    await retryFailedFlow(req.workspaceDir);
    expect((await runFlow({ workflow, workspaceDir: req.workspaceDir, runtime: new RemoteJobRuntime() })).status).toBe("completed");
    expect(await fs.readFile(path.join(req.workspaceDir, "operations.txt"), "utf8")).toBe("submit\nstatus\ncollect\n");
  });

  it("persists an adapter handle while a remote job is pending", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-remote-"));
    roots.push(workspaceDir);
    const runtime = new RemoteJobRuntime();
    const result = await runtime.runStage({
      workspaceDir, unitKey: "gpu", owner: "runner", instructions: "", outputs: ["results.json"], timeoutMs: 5_000,
      command: { cmd: process.execPath, args: ["-e", "console.log(JSON.stringify({version:1,status:'running',job_id:'job-1',adapter:'fake',retry_after_seconds:1}))"] },
    });
    expect(result.outcome).toBe("remote_pending");
    expect(result.remoteJob).toMatchObject({ adapter: "fake", jobId: "job-1", status: "running" });
    expect(result.retryAfterMs).toBe(1_000);
  });

  it("collects outputs after completion and sends a provider-side cancel operation", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-remote-lifecycle-"));
    roots.push(workspaceDir);
    const adapter = path.join(workspaceDir, "adapter.mjs");
    await fs.writeFile(adapter, [
      "import fs from 'node:fs';",
      "let body=''; process.stdin.on('data', c => body += c); process.stdin.on('end', () => {",
      "const req=JSON.parse(body); if (req.operation === 'collect') fs.writeFileSync('results.json','ok');",
      "const status = req.operation === 'cancel' ? 'cancelled' : req.operation === 'submit' ? 'running' : 'succeeded';",
      "console.log(JSON.stringify({version:1,status,job_id:'job-2',adapter:'fixture'})); });",
    ].join("\n"));
    const runtime = new RemoteJobRuntime();
    const command = { cmd: process.execPath, args: [adapter] };
    const pending = await runtime.runStage({ workspaceDir, unitKey: "gpu", owner: "runner", instructions: "", outputs: ["results.json"], timeoutMs: 5_000, command });
    expect(pending.outcome).toBe("remote_pending");
    const completed = await runtime.runStage({ workspaceDir, unitKey: "gpu", owner: "runner", instructions: "", outputs: ["results.json"], timeoutMs: 5_000, command, remoteJob: pending.remoteJob });
    expect(completed.outcome).toBe("success");
    await expect(fs.readFile(path.join(workspaceDir, "results.json"), "utf8")).resolves.toBe("ok");
    const cancelled = await runtime.runStage({ workspaceDir, unitKey: "gpu", owner: "runner", instructions: "", outputs: [], timeoutMs: 5_000, command, remoteJob: pending.remoteJob, remoteOperation: "cancel" });
    expect(cancelled.outcome).toBe("cancelled");
  });
});
