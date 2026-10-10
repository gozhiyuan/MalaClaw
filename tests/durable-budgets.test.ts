import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { TransactionalAttempts } from "../src/lib/workflow/transactional-attempts.js";
import { DurableBudgets } from "../src/lib/workflow/durable-budgets.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-budgets-"));
  roots.push(root);
  const file = path.join(root, "execution.sqlite");
  const store = await createSqliteExecutionStore(file);
  stores.push(store);
  const protocol = new TransactionalAttempts(store);
  protocol.setInputs("unit", 0, "input");
  const ticket = protocol.prepare({ unitKey: "unit", invocationId: "one", idempotencyKey: "key",
    inputRevision: 1, inputDigest: "input", owner: "worker", now: 1000, ttlMs: 100 });
  const budgets = new DurableBudgets(store);
  budgets.setLimit("model_tokens", 0, 1000);
  budgets.setLimit("model_calls", 0, 2);
  return { file, store, protocol, ticket, budgets };
}

describe("durable budget reservations", () => {
  it("does not grant model dispatch before token and call reservation", async () => {
    const { store, protocol, ticket, budgets } = await setup();
    expect(() => protocol.markDispatch(ticket, "model", 1001)).toThrow("requires a durable");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
    budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    protocol.markDispatch(ticket, "model", 1001);
    expect(budgets.remaining("model_tokens")).toBe(200);
    expect(store.transaction(tx => tx.get("budget_reservations", "one").value)).toMatchObject({ status: "dispatched" });
  });
  it("rolls back all resource holds when one ceiling is exceeded", async () => {
    const { budgets, store } = await setup();
    expect(() => budgets.reserve("one", { model_tokens: 800, model_calls: 3 })).toThrow("Budget exhausted");
    expect(budgets.remaining("model_tokens")).toBe(1000);
    expect(store.transaction(tx => tx.get("budget_reservations", "one").value)).toBeNull();
  });
  it("reserves once, rejects changed identity, and cannot lower a ceiling below committed holds", async () => {
    const { budgets, store } = await setup();
    const first = budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    expect(budgets.reserve("one", { model_calls: 1, model_tokens: 800 })).toEqual(first);
    expect(budgets.remaining("model_tokens")).toBe(200);
    expect(() => budgets.reserve("one", { model_tokens: 700, model_calls: 1 })).toThrow("rebound");
    const revision = store.transaction(tx => tx.get("controls", "budget:model_tokens").revision);
    expect(() => budgets.setLimit("model_tokens", revision, 799)).toThrow("below committed");
  });
  it("preserves unknown token usage across restart and releases only measured resources", async () => {
    const { file, store, budgets, protocol, ticket } = await setup();
    budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    protocol.markDispatch(ticket, "model", 1001);
    expect(budgets.report("one", { model_tokens: null, model_calls: 1 }).status).toBe("uncertain");
    expect(budgets.remaining("model_tokens")).toBe(200);
    expect(budgets.remaining("model_calls")).toBe(1);
    expect(() => budgets.voidBeforeDispatch("one")).toThrow("Cannot release");
    store.close();
    const reopened = await openSqliteExecutionStore(file);
    stores.push(reopened);
    const resumed = new DurableBudgets(reopened);
    expect(resumed.remaining("model_tokens")).toBe(200);
    expect(resumed.report("one", { model_tokens: 650, model_calls: 1 }).status).toBe("settled");
    expect(resumed.remaining("model_tokens")).toBe(350);
    resumed.report("one", { model_tokens: 650, model_calls: 1 });
    expect(resumed.remaining("model_tokens")).toBe(350);
  });
  it("cannot erase or revise measured usage, including partial update rollback", async () => {
    const { budgets, protocol, ticket } = await setup();
    budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    protocol.markDispatch(ticket, "model", 1001);
    budgets.report("one", { model_tokens: null, model_calls: 1 });
    expect(() => budgets.report("one", { model_tokens: 100, model_calls: 0 })).toThrow("cannot be overwritten");
    expect(budgets.remaining("model_tokens")).toBe(200);
    expect(budgets.report("one", { model_tokens: null, model_calls: null }).reported.model_calls).toBe(1);
    expect(() => budgets.report("one", { model_tokens: 0 })).toThrow("every reserved resource");
  });
  it("records actual overruns truthfully and prevents subsequent reservations", async () => {
    const { store, budgets, protocol, ticket } = await setup();
    budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    protocol.markDispatch(ticket, "model", 1001);
    budgets.report("one", { model_tokens: 1200, model_calls: 1 });
    expect(budgets.remaining("model_tokens")).toBe(0);
    expect(store.transaction(tx => tx.get("controls", "budget:model_tokens").value)).toEqual({ limit: 1000, held: 0, spent: 1200 });
    store.transaction(tx => tx.put("attempts", "two", 0, { invocation_id: "two", status: "prepared" }));
    expect(() => budgets.reserve("two", { model_tokens: 1 })).toThrow("Budget exhausted");
    expect(store.transaction(tx => tx.get("budget_reservations", "two").value)).toBeNull();
  });
  it("releases a never-dispatched reservation once and prevents dispatch afterward", async () => {
    const { budgets, protocol, ticket, store } = await setup();
    budgets.reserve("one", { model_tokens: 800, model_calls: 1 });
    expect(() => budgets.report("one", { model_tokens: 0, model_calls: 0 })).toThrow("requires a dispatched");
    budgets.voidBeforeDispatch("one");
    budgets.voidBeforeDispatch("one");
    expect(budgets.remaining("model_tokens")).toBe(1000);
    expect(() => protocol.markDispatch(ticket, "model", 1001)).toThrow("not available");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });
});
