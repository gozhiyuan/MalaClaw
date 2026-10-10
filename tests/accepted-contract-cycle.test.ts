import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { ArtifactRevisions } from "../src/lib/workflow/artifact-revisions.js";
import { DurableBudgets } from "../src/lib/workflow/durable-budgets.js";
import { beginTransaction, commitTransaction, endTransaction, journalTransition, transactionKey, type Transaction } from "../src/lib/workflow/contract-cycle.js";
import { ScriptRuntime } from "../src/lib/workflow/runtimes/script.js";
import { runValidators } from "../src/lib/workflow/validators.js";
import { initFlowState, loadFlowState, requestFlowControl, readFlowControl, createInitialFlowState, createFileFlowPersistence } from "../src/lib/workflow/state.js";
import { withFlowPersistence } from "../src/lib/workflow/flow-context.js";
import { computePin } from "../src/lib/workflow/pinning.js";
import { WorkflowDef } from "../src/lib/schema.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";
import { resumeAcceptedTransaction } from "../src/lib/workflow/accepted-contract-cycle.js";
import { destroyTaskWorkspace } from "../src/lib/workflow/task-workspace.js";
import { TransactionalFlowPersistence } from "../src/lib/workflow/transactional-flow-persistence.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
const transactions: Array<{ root: string; transaction: Transaction }> = [];
afterEach(async () => {
  for (const { root, transaction } of transactions.splice(0)) if (!transaction.settled) await endTransaction(root, transaction, "failed");
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const unit = { unitKey: "writer", reads: ["input.txt"], writes: ["paper.json"], owns: [], outputs: ["paper.json"] };
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-accepted-cycle-"));
  roots.push(root);
  const store = await createSqliteExecutionStore(path.join(root, "execution.sqlite"));
  stores.push(store);
  const revisions = new ArtifactRevisions(path.join(root, "objects"));
  const blob = await revisions.stage(Buffer.from("accepted input"));
  store.transaction(tx => tx.put("artifact_refs", "input.txt", 0, { ...blob, invocation_id: "bootstrap" }));
  await fs.writeFile(path.join(root, "input.txt"), "wrong projection");
  const acceptedBackend = { store, revisions, effect: "isolated" as const };
  const context = { invocationId: "one", snapshotId: "input/prompt identity", owner: "worker",
    objective: "write", strategy: "fixture", attempt: 1, acceptedBackend };
  async function begin(override: Partial<typeof context> = {}) {
    const result = await beginTransaction(root, unit, { ...context, ...override });
    if (!result.started) throw new Error(result.detail);
    transactions.push({ root, transaction: result.transaction });
    return result.transaction;
  }
  return { root, store, revisions, blob, acceptedBackend, context, begin };
}
async function writePaper(root: string, transaction: Transaction) {
  const result = await new ScriptRuntime().runStage({ workspaceDir: root, taskWorkspaceRoot: transaction.workspace.root,
    unitKey: unit.unitKey, owner: "worker", instructions: "fixture", outputs: ["paper.json"], timeoutMs: 5000,
    command: { cmd: process.execPath, args: ["-e", "const fs=require('fs');fs.writeFileSync('paper.json',JSON.stringify({body:fs.readFileSync('input.txt','utf8')}));"] } });
  expect(result.outcome).toBe("success");
  expect((await runValidators(["required_output_exists", "json_parseable"], unit.outputs, transaction.workspace.root)).pass).toBe(true);
}

describe("accepted-revision existing transaction lifecycle", () => {
  it("executes accepted task effects alongside a pinned run in the same scoped store", async () => {
    const { root, store, begin } = await setup();
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "writer", owner: "worker", outputs: ["paper.json"] }] });
    const repository = new TransactionalFlowPersistence(store);
    await repository.save(createInitialFlowState(workflow, computePin(workflow,
      { model_profile: "fixture", evaluator_configuration: "fixture" })));
    await withFlowPersistence(root, repository, async () => {
      const transaction = await begin();
      await writePaper(root, transaction);
      await commitTransaction(root, transaction);
      await journalTransition(root, transaction, "measured");
      await endTransaction(root, transaction, "committed");
      expect((await loadFlowState(root))?.runPin).toBeDefined();
      expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "committed" });
    });
    await expect(fs.stat(path.join(root, "paper.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(root, ".malaclaw", "flow", "state.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a scoped run repository backed by a different store before task preparation", async () => {
    const { root, store, context } = await setup();
    const other = await createSqliteExecutionStore(path.join(root, "other.sqlite"));
    stores.push(other);
    await withFlowPersistence(root, new TransactionalFlowPersistence(other), async () => {
      await expect(beginTransaction(root, unit, context)).rejects.toThrow(/same execution store/);
    });
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
    expect(other.transaction(tx => tx.list("attempts"))).toEqual([]);
  });

  it("refuses a scoped file authority even before it has created a run", async () => {
    const { root, store, context } = await setup();
    await withFlowPersistence(root, createFileFlowPersistence(root), async () => {
      await expect(beginTransaction(root, unit, context)).rejects.toThrow(/same execution store/);
    });
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
  });

  it("does not hide an existing physical file run behind a transactional scope", async () => {
    const { root, store, context } = await setup();
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "writer", owner: "worker" }] });
    await initFlowState(workflow, root);
    const original = await createFileFlowPersistence(root).load();
    await withFlowPersistence(root, new TransactionalFlowPersistence(store), async () => {
      await expect(beginTransaction(root, unit, context)).rejects.toThrow(/legacy file-backed run/);
    });
    expect(await createFileFlowPersistence(root).load()).toEqual(original);
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
  });

  it("refuses mixed-store receipt restoration before acquiring ownership", async () => {
    const { root, store, context, acceptedBackend } = await setup();
    const other = await createSqliteExecutionStore(path.join(root, "other.sqlite"));
    stores.push(other);
    await withFlowPersistence(root, new TransactionalFlowPersistence(other), async () => {
      await expect(resumeAcceptedTransaction(root, unit, context, acceptedBackend)).rejects.toThrow(/same execution store/);
    });
    expect(store.transaction(tx => tx.list("leases"))).toEqual([]);
  });

  it.each(["pause", "cancel"] as const)("blocks new tasks on a shared-store operator %s without partial input/claim changes", async action => {
    const { root, store, context } = await setup();
    const operator = new TransactionalFlowPersistence(store);
    const control = await operator.request(action);
    const result = await beginTransaction(root, unit, context);
    expect(result).toMatchObject({ started: false, outcome: "operator_required" });
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
    expect(store.transaction(tx => tx.list("claims"))).toEqual([]);
    expect(store.transaction(tx => tx.list("units"))).toEqual([]);
    expect(await operator.control()).toEqual(control);
  });

  it("recovers a real killed worker after acceptance without a second dispatch", async () => {
    const { root, store, context, acceptedBackend } = await setup();
    const moduleUrl = pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href;
    const child = fork(fileURLToPath(new URL("./fixtures/execution-store-crash.mjs", import.meta.url)),
      [moduleUrl, path.join(root, "execution.sqlite"), "cycle_accepted", path.join(root, "objects")],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    // Observe rejection even if the readiness wait fails first.
    void exited.catch(() => {});
    let taskRoot: string | undefined;
    try {
      taskRoot = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Worker readiness timed out: ${stderr}`)), 10_000);
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("message", message => {
          clearTimeout(timeout);
          const result = message as { phase: string; taskRoot: string };
          if (result.phase !== "cycle_accepted") reject(new Error("Wrong worker boundary"));
          else resolve(result.taskRoot);
        });
      });
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    if (taskRoot) await fs.rm(taskRoot, { recursive: true, force: true });
    const intent = store.transaction(tx => tx.get("dispatch_intents", "one"));
    const lease = store.transaction(tx => tx.get<{ lease_expires_at: string }>("leases", "writer").value!);
    const restored = await resumeAcceptedTransaction(root, unit,
      { ...context, now: Date.parse(lease.lease_expires_at) + 1 }, acceptedBackend);
    transactions.push({ root, transaction: restored });
    expect(JSON.parse(await fs.readFile(path.join(restored.workspace.root, "paper.json"), "utf8")))
      .toEqual({ body: "accepted input" });
    expect(store.transaction(tx => tx.get("dispatch_intents", "one"))).toEqual(intent);
    expect((await runValidators(["required_output_exists", "json_parseable"], unit.outputs, restored.workspace.root)).pass).toBe(true);
    await journalTransition(root, restored, "measured");
    await endTransaction(root, restored, "committed");
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "committed" });
  });

  async function abandon(transaction: Transaction) {
    // Simulate loss of the private workspace/owner, not a terminal failure.
    await transaction.stopHeartbeat();
    transaction.accepted!.protocol.release(transaction.accepted!.ticket);
    await destroyTaskWorkspace(transaction.workspace);
    transaction.settled = true;
  }

  it("restores accepted effects without redispatch or premature objective completion", async () => {
    const { root, store, begin, context, acceptedBackend } = await setup();
    const original = await begin();
    await writePaper(root, original);
    await commitTransaction(root, original);
    await journalTransition(root, original, "measured");
    const intent = store.transaction(tx => tx.get("dispatch_intents", "one"));
    const reference = store.transaction(tx => tx.get("artifact_refs", "paper.json"));
    await abandon(original);
    const restored = await resumeAcceptedTransaction(root, unit, context, acceptedBackend);
    transactions.push({ root, transaction: restored });
    expect(restored.accepted!.ticket.lease.generation).toBeGreaterThan(original.accepted!.ticket.lease.generation);
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "artifacts_accepted" });
    expect(JSON.parse(await fs.readFile(path.join(restored.workspace.root, "paper.json"), "utf8")))
      .toEqual({ body: "accepted input" });
    expect(store.transaction(tx => tx.get("dispatch_intents", "one"))).toEqual(intent);
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.json"))).toEqual(reference);
    expect((await runValidators(["required_output_exists", "json_parseable"], unit.outputs, restored.workspace.root)).pass).toBe(true);
    await journalTransition(root, restored, "measured");
    await endTransaction(root, restored, "committed");
    await expect(resumeAcceptedTransaction(root, unit, context, acceptedBackend)).rejects.toThrow("Only unfinished accepted work");
  });

  it("refuses restoration by a competing live owner and with changed input identity", async () => {
    const { root, store, begin, context, acceptedBackend } = await setup();
    const original = await begin();
    await writePaper(root, original);
    await commitTransaction(root, original);
    const lease = store.transaction(tx => tx.get("leases", "writer"));
    await expect(resumeAcceptedTransaction(root, unit, { ...context, owner: "competitor" }, acceptedBackend))
      .rejects.toThrow("live owner");
    await expect(resumeAcceptedTransaction(root, unit, { ...context, snapshotId: "different" }, acceptedBackend))
      .rejects.toThrow("original input identity");
    expect(store.transaction(tx => tx.get("leases", "writer"))).toEqual(lease);
  });

  it("does not resurrect a failed gate or stale accepted output", async () => {
    const { root, store, begin, context, acceptedBackend, blob } = await setup();
    const original = await begin();
    await writePaper(root, original);
    await commitTransaction(root, original);
    await abandon(original);
    store.transaction(tx => tx.put("artifact_refs", "paper.json", 1, { ...blob, invocation_id: "newer" }));
    await expect(resumeAcceptedTransaction(root, unit, context, acceptedBackend)).rejects.toThrow("Accepted revisions changed");
    expect(store.transaction(tx => tx.get("leases", "writer").value)).toBeNull();
    // A failed scientific gate is terminal even if its accepted bytes survive.
    store.transaction(tx => {
      const attempt = tx.get<Record<string, unknown>>("attempts", "one");
      tx.put("attempts", "one", attempt.revision, { ...attempt.value, status: "failed" });
    });
    await expect(resumeAcceptedTransaction(root, unit, context, acceptedBackend)).rejects.toThrow("Only unfinished accepted work");
  });

  it("preserves the receipt and releases ownership if restored bytes are unavailable", async () => {
    const { root, store, begin, context, acceptedBackend } = await setup();
    const original = await begin();
    await writePaper(root, original);
    await commitTransaction(root, original);
    const reference = store.transaction(tx => tx.get<{ digest: string }>("artifact_refs", "paper.json").value!);
    const receipt = store.transaction(tx => tx.get("acceptance_receipts", "one"));
    await abandon(original);
    await fs.unlink(path.join(root, "objects", reference.digest));
    await expect(resumeAcceptedTransaction(root, unit, context, acceptedBackend)).rejects.toThrow();
    expect(store.transaction(tx => tx.get("leases", "writer").value)).toBeNull();
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one"))).toEqual(receipt);
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "artifacts_accepted" });
  });

  it("runs the existing begin/commit/measure/end boundary and rematerializes accepted outputs", async () => {
    const { root, store, revisions, begin, context } = await setup();
    const transaction = await begin();
    await writePaper(root, transaction);
    expect(await commitTransaction(root, transaction)).toEqual({ committed: ["paper.json"] });
    await journalTransition(root, transaction, "measured");
    await endTransaction(root, transaction, "committed");
    await endTransaction(root, transaction, "failed");
    store.transaction(tx => {
      expect(tx.get("attempts", "one").value).toMatchObject({ status: "committed" });
      expect(tx.get("leases", "writer").value).toBeNull();
      expect(tx.read<{ to: string }>("attempt_transitions", "writer").map(e => e.value.to))
        .toEqual(["prepared", "dispatched", "applied", "measured", "committed"]);
    });
    await expect(fs.access(path.join(root, "paper.json"))).rejects.toThrow();
    await expect(fs.access(path.join(root, ".malaclaw/claims"))).rejects.toThrow();
    await expect(fs.access(path.join(root, ".malaclaw/attempts"))).rejects.toThrow();
    const consumer = { unitKey: "review", reads: ["paper.json"], writes: ["review.txt"], owns: [], outputs: ["review.txt"] };
    const next = await beginTransaction(root, consumer, { ...context, invocationId: "two", snapshotId: "review inputs" });
    if (!next.started) throw new Error(next.detail);
    transactions.push({ root, transaction: next.transaction });
    expect(JSON.parse(await fs.readFile(path.join(next.transaction.workspace.root, "paper.json"), "utf8"))).toEqual({ body: "accepted input" });
    const reference = store.transaction(tx => tx.get<{ digest: string; bytes: number }>("artifact_refs", "paper.json").value!);
    expect(JSON.parse((await revisions.read({ digest: reference.digest, bytes: reference.bytes })).toString())).toEqual({ body: "accepted input" });
    await endTransaction(root, next.transaction, "failed");
  });

  it("rolls back competing input binding and claim changes when the original lease is live", async () => {
    const { root, store, context, begin } = await setup();
    await begin();
    const original = store.transaction(tx => tx.get("units", "writer"));
    const proposed = { ...context, invocationId: "two", snapshotId: "changed inputs" };
    const refused = await beginTransaction(root, unit, proposed);
    expect(refused).toMatchObject({ started: false, outcome: "requires_reconciliation" });
    expect(store.transaction(tx => tx.get("units", "writer"))).toEqual(original);
    expect(store.transaction(tx => tx.get("claims", transactionKey("writer", proposed)).value)).toBeNull();
  });

  it("cannot silently switch an existing legacy run to accepted-revision persistence", async () => {
    const { root, store, context } = await setup();
    const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "writer", owner: "worker", kind: "mutation", runtime: "script", command: { cmd: "node", args: ["-e", ""] } }] });
    await initFlowState(workflow, root);
    const before = await loadFlowState(root);
    await expect(beginTransaction(root, unit, context)).rejects.toThrow("legacy file-backed run");
    expect(await loadFlowState(root)).toEqual(before);
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
  });

  it("does not ignore an operator pause written before a legacy run initialized", async () => {
    const { root, store, context } = await setup();
    await requestFlowControl(root, "pause");
    const before = await readFlowControl(root);
    await expect(beginTransaction(root, unit, context)).rejects.toThrow("legacy attempt state");
    expect(await readFlowControl(root)).toEqual(before);
    expect(store.transaction(tx => tx.list("attempts"))).toEqual([]);
  });

  it("invalid heartbeat configuration fails before dispatch and still releases ownership", async () => {
    const { root, store, context, acceptedBackend } = await setup();
    await expect(beginTransaction(root, unit, { ...context, acceptedBackend: { ...acceptedBackend, heartbeatIntervalMs: 3_000_000_000 } }))
      .rejects.toThrow("Invalid heartbeat interval");
    expect(store.transaction(tx => tx.get("leases", "writer").value)).toBeNull();
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });

  it("retains model holds and uncertainty after cancellation; a changed key cannot bypass it", async () => {
    const { root, store, revisions, context } = await setup();
    const budgets = new DurableBudgets(store);
    budgets.setLimit("model_tokens", 0, 1000);
    budgets.setLimit("model_calls", 0, 1);
    const acceptedBackend = { store, revisions, effect: "model" as const, budgetAmounts: { model_tokens: 1000, model_calls: 1 } };
    const result = await beginTransaction(root, unit, { ...context, acceptedBackend });
    if (!result.started) throw new Error(result.detail);
    transactions.push({ root, transaction: result.transaction });
    await endTransaction(root, result.transaction, "cancelled");
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "uncertain" });
    expect(budgets.remaining("model_tokens")).toBe(0);
    const before = store.transaction(tx => tx.get("units", "writer"));
    const again = await beginTransaction(root, unit, { ...context, invocationId: "two", snapshotId: "different", acceptedBackend });
    expect(again).toMatchObject({ started: false, outcome: "requires_reconciliation" });
    expect(store.transaction(tx => tx.get("units", "writer"))).toEqual(before);
    expect(store.transaction(tx => tx.read<{ to: string }>("attempt_transitions", "writer").at(-1)?.value.to)).toBe("uncertain");
  });

  it("rejects stale finalization after acceptance and preserves both the receipt and newer revisions", async () => {
    const { root, store, begin, blob } = await setup();
    const transaction = await begin();
    await writePaper(root, transaction);
    await commitTransaction(root, transaction);
    store.transaction(tx => tx.put("artifact_refs", "paper.json", 1, { ...blob, invocation_id: "newer" }));
    await expect(journalTransition(root, transaction, "measured")).rejects.toThrow("before contract finalization");
    await endTransaction(root, transaction, "failed");
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).not.toBeNull();
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.json").value)).toMatchObject({ invocation_id: "newer" });
  });

  it("rejects undeclared writes atomically and records one terminal result", async () => {
    const { root, store, begin } = await setup();
    const transaction = await begin();
    await fs.writeFile(path.join(transaction.workspace.root, "paper.json"), '{}');
    await fs.writeFile(path.join(transaction.workspace.root, "undeclared.txt"), "invalid");
    expect(await commitTransaction(root, transaction)).toEqual({ violation: "undeclared_write", undeclared: ["undeclared.txt"] });
    await endTransaction(root, transaction, "failed");
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.json").value)).toBeNull();
    expect(store.transaction(tx => tx.read<{ to: string }>("attempt_transitions", "writer").filter(e => e.value.to === "failed"))).toHaveLength(1);
  });

  it("cleans ownership after materialization fails rather than falling back to canonical inputs", async () => {
    const { root, store, context, blob } = await setup();
    await fs.unlink(path.join(root, "objects", blob.digest));
    await expect(beginTransaction(root, unit, context)).rejects.toThrow();
    expect(store.transaction(tx => tx.get("leases", "writer").value)).toBeNull();
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "failed" });
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });

  it("drains SQL heartbeat shutdown and keeps lease generations monotonic after release", async () => {
    const { root, store, begin, context, acceptedBackend } = await setup();
    const transaction = await begin({ acceptedBackend: { ...acceptedBackend, heartbeatIntervalMs: 20 } });
    const generation = transaction.accepted!.ticket.lease.generation;
    await vi.waitFor(() => expect(store.transaction(tx => tx.get<{ renewals_without_progress: number }>("leases", "writer").value?.renewals_without_progress)).toBeGreaterThan(0));
    await endTransaction(root, transaction, "failed");
    expect(store.transaction(tx => tx.get("leases", "writer").value)).toBeNull();
    const next = await beginTransaction(root, unit, { ...context, invocationId: "two", attempt: 2 });
    if (!next.started) throw new Error(next.detail);
    transactions.push({ root, transaction: next.transaction });
    expect(next.transaction.accepted!.ticket.lease.generation).toBeGreaterThan(generation);
  });
});
