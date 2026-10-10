import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorkflowDef } from "../src/lib/schema.js";
import { TransactionalExecutionServices } from "../src/lib/workflow/transactional-execution-services.js";
import { createSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { computePin } from "../src/lib/workflow/pinning.js";
import { beginTransaction, commitTransaction, endTransaction, journalTransition } from "../src/lib/workflow/contract-cycle.js";
import { loadFlowState, requestFlowControl, initFlowState } from "../src/lib/workflow/state.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  stores.splice(0).forEach(store => store.close());
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "writer", owner: "worker", outputs: ["paper.json"] }] });
const pin = computePin(workflow, { model_profile: "fixture", evaluator_configuration: "fixture" });
const unit = { unitKey: "writer", reads: [], writes: ["paper.json"], owns: [], outputs: ["paper.json"] };
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-services-"));
  roots.push(root);
  const store = await createSqliteExecutionStore(path.join(root, "execution.sqlite"));
  stores.push(store);
  return { root, store, services: new TransactionalExecutionServices(root, store) };
}

it("initializes a pinned run atomically and replays without advancing generation or events", async () => {
  const { root, services } = await setup();
  const first = await services.initialize(workflow, pin);
  const events = await services.persistence.events();
  expect(first.generation).toBe(1);
  expect(events.map(event => event.type)).toEqual(["flow_initialized"]);
  expect(await services.initialize(workflow, pin)).toEqual(first);
  expect(await services.persistence.events()).toEqual(events);
  await services.scope(async () => expect(await loadFlowState(root)).toEqual(first));
  await expect(services.initialize(workflow, { ...pin, model_profile: "changed" })).rejects.toThrow(/identity changed/);
  expect(await services.persistence.load()).toEqual(first);
});

it("serializes concurrent initializers into one run and one initialization event", async () => {
  const { services } = await setup();
  const [first, second] = await Promise.all([services.initialize(workflow, pin), services.initialize(workflow, pin)]);
  expect(second).toEqual(first);
  expect((await services.persistence.events()).map(event => event.type)).toEqual(["flow_initialized"]);
});

it("rolls back the first run snapshot when initialization event storage fails", async () => {
  const { root, store } = await setup();
  const failing: ExecutionStore = {
    transaction: body => store.transaction(tx => body({ ...tx, append: () => { throw new Error("fixture event failure"); } })),
    close: () => {},
  };
  const services = new TransactionalExecutionServices(root, failing);
  await expect(services.initialize(workflow, pin)).rejects.toThrow("fixture event failure");
  expect(store.transaction(tx => tx.get("runs", "flow"))).toEqual({ revision: 0, value: null });
  expect(store.transaction(tx => tx.read("events", "run"))).toEqual([]);
});

it("shares run, task effects, model holds and operator controls without file-state writes", async () => {
  const { root, store, services } = await setup();
  await services.initialize(workflow, pin);
  services.budgets.setLimit("model_tokens", 0, 100);
  services.budgets.setLimit("model_calls", 0, 2);
  await services.scope(async () => {
    const context = { invocationId: "one", snapshotId: "inputs", owner: "worker",
      objective: "write", strategy: "fixture", attempt: 1,
      acceptedBackend: services.taskBackend("model", { model_tokens: 60, model_calls: 1 }) };
    const result = await beginTransaction(root, unit, context);
    if (!result.started) throw new Error(result.detail);
    const transaction = result.transaction;
    try {
      await fs.writeFile(path.join(transaction.workspace.root, "paper.json"), JSON.stringify({ title: "fixture" }));
      await commitTransaction(root, transaction);
      await journalTransition(root, transaction, "measured");
      await endTransaction(root, transaction, "committed");
    } finally { if (!transaction.settled) await endTransaction(root, transaction, "failed"); }
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).not.toBeNull();
    // Artifact acceptance must not invent a provider usage report/refund.
    expect(services.budgets.remaining("model_tokens")).toBe(40);
    await requestFlowControl(root, "pause");
    const stopped = await beginTransaction(root, unit, { ...context, invocationId: "two", attempt: 2 });
    expect(stopped).toMatchObject({ started: false, outcome: "operator_required" });
    expect(store.transaction(tx => tx.get("attempts", "two").value)).toBeNull();
  });
  await expect(fs.stat(path.join(root, "paper.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await loadFlowState(root)).toBeNull();
  expect((await services.persistence.load())?.runPin).toEqual(pin);
});

it.each(["attempts", "controls", "budget_reservations"] as const)("refuses orphan %s before first initialization", async bucket => {
  const { store, services } = await setup();
  store.transaction(tx => tx.put(bucket, "orphan", 0, { fixture: true }));
  await expect(services.initialize(workflow, pin)).rejects.toThrow(/Orphan/);
  expect(await services.persistence.load()).toBeNull();
  expect(await services.persistence.events()).toEqual([]);
});

it("refuses a removed run and physical legacy state without initializing a replacement", async () => {
  const a = await setup();
  a.store.transaction(tx => tx.put("runs", "flow", 0, null));
  await expect(a.services.initialize(workflow, pin)).rejects.toThrow(/removed/);
  const b = await setup();
  await initFlowState(workflow, b.root);
  await expect(b.services.initialize(workflow, pin)).rejects.toThrow(/legacy file-backed/);
  expect(await b.services.persistence.load()).toBeNull();
});

it("permits imported accepted inputs without taking ownership of the caller's store", async () => {
  const { store, services } = await setup();
  const blob = await services.revisions.stage(Buffer.from("accepted source"));
  store.transaction(tx => tx.put("artifact_refs", "source.txt", 0, { ...blob, invocation_id: "import" }));
  await services.initialize(workflow, pin);
  await expect(services.scope(async () => { throw new Error("scope failure"); })).rejects.toThrow("scope failure");
  expect(store.transaction(tx => tx.get("artifact_refs", "source.txt").value)).toMatchObject(blob);
});
