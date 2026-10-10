import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { withFlowPersistence, scopedFlowPersistence } from "../src/lib/workflow/flow-context.js";
import { FlowState, createFileFlowPersistence, loadFlowState, saveFlowState, appendEvent, readEvents,
  requestFlowControl, readFlowControl, clearFlowControl, createInitialFlowState } from "../src/lib/workflow/state.js";
import { computePin } from "../src/lib/workflow/pinning.js";
import { TransactionalFlowPersistence } from "../src/lib/workflow/transactional-flow-persistence.js";
import { createSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";
import type { FlowPersistence } from "../src/lib/workflow/flow-persistence.js";
import { WorkflowDef } from "../src/lib/schema.js";
import { runFlow, runFlowUnlocked, approveFlow, approveAllFlow, respondToApproval, pauseFlow, cancelFlow,
  recoverOrphanedFlow, resumeFlow, retryFailedFlow, migrateFlow, reopenFlowFrom, forkFlow,
  reconcilePendingCommits, materializeCorrectiveDispatch } from "../src/lib/workflow/engine.js";
import { DryRunRuntime } from "../src/lib/workflow/runtimes/dry-run.js";
import { reconcileRemoteSubmission } from "../src/lib/workflow/remote-reconciliation.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-context-"));
  roots.push(root);
  const store = await createSqliteExecutionStore(path.join(root, "execution.sqlite"));
  stores.push(store);
  return { root, store, repository: new TransactionalFlowPersistence(store) };
}
const fresh = (name: string) => FlowState.parse({ workflowHash: name, irVersion: 2, units: { writer: {} }, updatedAt: "initial" });
const workflow = WorkflowDef.parse({ ir_version: 2, stages: [{ id: "writer", owner: "writer", outputs: ["paper.md"] }] });

it("routes state, events and controls to one scoped repository without creating file state", async () => {
  const { root, repository } = await setup();
  await withFlowPersistence(root, repository, async () => {
    await saveFlowState(root, fresh("sql"), [{ type: "state_committed" }]);
    await appendEvent(root, { type: "qualified" });
    const pause = await requestFlowControl(root, "pause");
    expect((await readFlowControl(root))?.action).toBe("pause");
    const cancel = await requestFlowControl(root, "cancel");
    await expect(clearFlowControl(root, pause)).rejects.toThrow(/changed before acknowledgement/);
    expect(await readFlowControl(root)).toEqual(cancel);
    await clearFlowControl(root, cancel);
    expect(await readFlowControl(root)).toBeNull();
    expect((await loadFlowState(root))?.workflowHash).toBe("sql");
    expect((await readEvents(root)).map(event => event.type)).toEqual(["state_committed", "qualified", "operator_pause_requested", "operator_cancel_requested"]);
  });
  await expect(fs.stat(path.join(root, ".malaclaw"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await repository.load())?.workflowHash).toBe("sql"); // caller still owns the store
});

it("keeps parallel asynchronous workspaces isolated", async () => {
  const a = await setup(), b = await setup();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const first = withFlowPersistence(a.root, a.repository, async () => {
    await saveFlowState(a.root, fresh("first"));
    await barrier;
    return (await loadFlowState(a.root))?.workflowHash;
  });
  const second = withFlowPersistence(b.root, b.repository, async () => {
    await saveFlowState(b.root, fresh("second"));
    release();
    return (await loadFlowState(b.root))?.workflowHash;
  });
  expect(await Promise.all([first, second])).toEqual(["first", "second"]);
  expect(scopedFlowPersistence(a.root)).toBeUndefined();
});

it("refuses cross-workspace access instead of using a file fallback", async () => {
  const a = await setup(), b = await setup();
  await withFlowPersistence(a.root, a.repository, async () => {
    await expect(loadFlowState(b.root)).rejects.toThrow(/does not match/);
    await expect(requestFlowControl(b.root, "cancel")).rejects.toThrow(/does not match/);
  });
  await expect(fs.stat(path.join(b.root, ".malaclaw"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects switching a live workspace's authority, even to a file repository", async () => {
  const { root, repository } = await setup();
  await withFlowPersistence(root, repository, async () => {
    await expect(withFlowPersistence(root, createFileFlowPersistence(root), () => saveFlowState(root, fresh("wrong"))))
      .rejects.toThrow(/switch persistence authority/);
    expect(await loadFlowState(root)).toBeNull();
  });
});

it("binds filesystem aliases to the same workspace authority", async () => {
  const { root, repository } = await setup();
  const alias = path.join(root, "workspace-alias");
  await fs.symlink(root, alias, "dir");
  await withFlowPersistence(root, repository, async () => {
    await saveFlowState(root, fresh("same-workspace"));
    expect((await loadFlowState(alias))?.workflowHash).toBe("same-workspace");
    await expect(withFlowPersistence(alias, createFileFlowPersistence(alias), () => loadFlowState(alias)))
      .rejects.toThrow(/switch persistence authority/);
  });
});

it("allows explicit nested workspaces and restores the parent after nested failure", async () => {
  const a = await setup(), b = await setup();
  await withFlowPersistence(a.root, a.repository, async () => {
    await saveFlowState(a.root, fresh("parent"));
    await expect(withFlowPersistence(b.root, b.repository, async () => {
      await saveFlowState(b.root, fresh("child"));
      throw new Error("nested failure");
    })).rejects.toThrow("nested failure");
    expect((await loadFlowState(a.root))?.workflowHash).toBe("parent");
    await withFlowPersistence(a.root, a.repository, () => appendEvent(a.root, { type: "parent_restored" }));
  });
  expect((await b.repository.load())?.workflowHash).toBe("child");
});

it("rejects escaped asynchronous callbacks after their scope ended", async () => {
  const { root, repository } = await setup();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let late!: Promise<void>;
  await withFlowPersistence(root, repository, () => {
    late = gate.then(() => appendEvent(root, { type: "late" }));
  });
  release();
  await expect(late).rejects.toThrow(/scope has ended/);
  expect(await repository.events()).toEqual([]);
  await expect(fs.stat(path.join(root, ".malaclaw"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("propagates repository failures without consulting existing file state", async () => {
  const { root, repository } = await setup();
  await createFileFlowPersistence(root).save(fresh("legacy"));
  const broken: FlowPersistence = { atomicStateEvents: true, load: async () => { throw new Error("store unreadable"); },
    save: repository.save.bind(repository), append: repository.append.bind(repository), events: repository.events.bind(repository),
    control: repository.control.bind(repository), request: repository.request.bind(repository), clear: repository.clear.bind(repository) };
  await withFlowPersistence(root, broken, async () => {
    await expect(loadFlowState(root)).rejects.toThrow("store unreadable");
  });
  expect((await loadFlowState(root))?.workflowHash).toBe("legacy");
});

it("runs the actual file engine inside the same scoped repository", async () => {
  const { root } = await setup();
  const repository = createFileFlowPersistence(root);
  await withFlowPersistence(root, repository, async () => {
    const completed = await runFlow({ workflow, workspaceDir: root, runtime: new DryRunRuntime() });
    expect(completed.status).toBe("completed");
    expect(scopedFlowPersistence(root)).toBe(repository);
    expect((await loadFlowState(root))?.generation).toBe(completed.generation);
    expect((await readEvents(root)).some(event => event.type === "unit_succeeded")).toBe(true);
  });
});

it("initializes SQL with a complete pin and accepts later status changes without repinning", async () => {
  const { root, repository } = await setup();
  const pin = computePin(workflow, { model_profile: "fixture", evaluator_configuration: "fixture" });
  const state = createInitialFlowState(workflow, pin);
  await withFlowPersistence(root, repository, async () => {
    await saveFlowState(root, state, [{ type: "flow_initialized" }]);
    expect((await loadFlowState(root))?.runPin).toEqual(pin);
    expect(state.generation).toBe(1);
    state.status = "running";
    await saveFlowState(root, state);
    expect(state.generation).toBe(2);
    expect((await readEvents(root)).map(event => event.type)).toEqual(["flow_initialized"]);
  });
});

it("rolls back pinned initialization and its event together if event persistence fails", async () => {
  const { root, store, repository } = await setup();
  const transact = store.transaction.bind(store);
  store.transaction = body => transact(tx => {
    const append = tx.append.bind(tx);
    tx.append = () => { throw new Error("initial event unavailable"); };
    try { return body(tx); }
    finally { tx.append = append; }
  });
  const state = createInitialFlowState(workflow, computePin(workflow, { model_profile: "fixture", evaluator_configuration: "fixture" }));
  await withFlowPersistence(root, repository, async () => {
    await expect(saveFlowState(root, state, [{ type: "flow_initialized" }])).rejects.toThrow("initial event unavailable");
    expect(state.generation).toBe(0);
    expect(await loadFlowState(root)).toBeNull();
    expect(await readEvents(root)).toEqual([]);
    store.transaction = transact;
    await saveFlowState(root, state, [{ type: "flow_initialized" }]);
    expect((await loadFlowState(root))?.runPin).toEqual(state.runPin);
  });
});

it("never exposes an unpinned first state save in the public file engine", async () => {
  const { root } = await setup();
  const repository = createFileFlowPersistence(root);
  const save = repository.save.bind(repository);
  const pins: Array<FlowState["runPin"]> = [];
  repository.save = async (state, events) => { pins.push(structuredClone(state.runPin)); await save(state, events); };
  await withFlowPersistence(root, repository, async () => {
    expect((await runFlow({ workflow, workspaceDir: root, runtime: new DryRunRuntime() })).status).toBe("completed");
  });
  expect(pins.length).toBeGreaterThan(0);
  expect(pins.every(pin => pin?.manifest_digest && pin.ir_version === workflow.ir_version)).toBe(true);
});

it("refuses legacy scheduler/operator mutations in a transactional scope before filesystem effects", async () => {
  const { root, repository } = await setup();
  const options = { workflow, workspaceDir: root, runtime: new DryRunRuntime() };
  const operations = [() => runFlow(options), () => runFlowUnlocked(options), () => reconcilePendingCommits(root),
    () => materializeCorrectiveDispatch(options, fresh("sql"), { stageId: "dispatch", actionId: "action", tool: "tool", findingIds: [] }),
    () => approveFlow(root, "review"), () => approveAllFlow(root), () => respondToApproval(root, "review", {}),
    () => pauseFlow(root), () => cancelFlow(root), () => recoverOrphanedFlow(root), () => resumeFlow(root),
    () => retryFailedFlow(root), () => migrateFlow(root, workflow), () => reopenFlowFrom(root, workflow, "writer"),
    () => forkFlow(root, workflow, { fromStage: "writer", name: "fork", target: "fork" }),
    () => reconcileRemoteSubmission(root, "writer", "intent", { outcome: "not_submitted" }, "inspection")];
  await withFlowPersistence(root, repository, async () => {
    for (const operation of operations) await expect(operation()).rejects.toThrow(/not activated/);
    expect(await loadFlowState(root)).toBeNull();
  });
  await expect(fs.stat(path.join(root, ".malaclaw"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(path.join(root, "reports"))).rejects.toMatchObject({ code: "ENOENT" });
});
