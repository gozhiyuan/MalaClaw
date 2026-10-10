import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { TransactionalAttempts } from "../src/lib/workflow/transactional-attempts.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";
import { DurableBudgets } from "../src/lib/workflow/durable-budgets.js";
import { TransactionalFlowPersistence } from "../src/lib/workflow/transactional-flow-persistence.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-attempt-store-"));
  roots.push(root);
  const file = path.join(root, "execution.sqlite");
  const store = await createSqliteExecutionStore(file);
  stores.push(store);
  const protocol = new TransactionalAttempts(store);
  const inputRevision = protocol.setInputs("unit", 0, "input");
  const input = { unitKey: "unit", invocationId: "one", idempotencyKey: "key",
    inputRevision, inputDigest: "input", owner: "worker", now: 1000, ttlMs: 100 };
  return { file, store, protocol, input };
}

describe("transactional attempt protocol", () => {
  it.each(["pause", "cancel"] as const)("fences a %s arriving between preparation and dispatch without spending permission", async action => {
    const { store, protocol, input } = await setup();
    const ticket = protocol.prepare(input);
    const budgets = new DurableBudgets(store);
    budgets.setLimit("model_tokens", 0, 1000);
    budgets.setLimit("model_calls", 0, 1);
    budgets.reserve("one", { model_tokens: 1000, model_calls: 1 });
    const before = store.transaction(tx => tx.get("budget_reservations", "one"));
    const operator = new TransactionalFlowPersistence(store);
    const control = await operator.request(action);
    expect(() => protocol.markDispatch(ticket, "model", 1001)).toThrow("explicit resume");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "prepared" });
    expect(store.transaction(tx => tx.get("budget_reservations", "one"))).toEqual(before);
    await operator.clear(control);
    protocol.markDispatch(ticket, "model", 1002);
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toMatchObject({ effect: "model" });
  });

  it("atomically prepares a claim, lease, attempt, pointer and journal", async () => {
    const { store, protocol, input } = await setup();
    const ticket = protocol.prepare(input);
    store.transaction(tx => {
      expect(tx.get("claims", "key").value).toMatchObject({ invocation_id: "one" });
      expect(tx.get("attempts", "one").value).toEqual(ticket.attempt);
      expect(tx.get("leases", "unit").value).toEqual(ticket.lease);
      expect(tx.get("controls", "active:unit").value).toEqual({ invocation_id: "one" });
      expect(tx.read("attempt_transitions", "unit")).toHaveLength(1);
    });
    expect(protocol.prepare(input)).toEqual(ticket);
    expect(store.transaction(tx => tx.read("attempt_transitions", "unit"))).toHaveLength(1);
  });
  it("does not leave a new claim when another attempt holds the lease", async () => {
    const { store, protocol, input } = await setup();
    protocol.prepare(input);
    expect(() => protocol.prepare({ ...input, invocationId: "two", idempotencyKey: "other" })).toThrow("live attempt");
    expect(store.transaction(tx => tx.get("claims", "other"))).toEqual({ revision: 0, value: null });
    expect(store.transaction(tx => tx.get("attempts", "two"))).toEqual({ revision: 0, value: null });
  });
  it("fences expired workers and workers superseded by a takeover", async () => {
    const { store, protocol, input } = await setup();
    const old = protocol.prepare(input);
    expect(() => protocol.markDispatch(old, "model", 1100)).toThrow("expired");
    const next = protocol.prepare({ ...input, invocationId: "two", idempotencyKey: "other", now: 1100 });
    expect(next.lease.generation).toBeGreaterThan(old.lease.generation);
    expect(() => protocol.markDispatch(old, "model", 1101)).toThrow("superseded");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });
  it("prevents dispatch on changed input revisions", async () => {
    const { store, protocol, input } = await setup();
    const ticket = protocol.prepare(input);
    protocol.setInputs("unit", input.inputRevision, "new input");
    expect(() => protocol.markDispatch(ticket, "isolated", 1001)).toThrow("inputs changed");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });
  it("persists dispatch intent and refuses duplicate calls after reopen", async () => {
    const { store, protocol, input, file } = await setup();
    const ticket = protocol.prepare(input);
    const budgets = new DurableBudgets(store);
    budgets.setLimit("model_tokens", 0, 1000);
    budgets.setLimit("model_calls", 0, 10);
    budgets.reserve("one", { model_tokens: 100, model_calls: 1 });
    protocol.markDispatch(ticket, "model", 1001);
    store.close();
    const reopened = await openSqliteExecutionStore(file);
    stores.push(reopened);
    const resumed = new TransactionalAttempts(reopened);
    expect(() => resumed.markDispatch(ticket, "model", 1002)).toThrow("permission was already consumed");
    expect(() => resumed.prepare({ ...input, now: 1002 })).toThrow("dispatch boundary");
    reopened.transaction(tx => {
      expect(tx.get("dispatch_intents", "one").value).toMatchObject({ effect: "model" });
      expect(tx.get("attempts", "one").value).toMatchObject({ status: "dispatched" });
      expect(tx.read("attempt_transitions", "unit")).toHaveLength(2);
    });
  });
  it("does not hide uncertain dispatch by changing its work identity", async () => {
    const { store, protocol, input } = await setup();
    const ticket = protocol.prepare(input);
    protocol.markDispatch(ticket, "provider_read", 1001);
    const revision = protocol.setInputs("unit", 1, "changed");
    expect(() => protocol.prepare({ ...input, invocationId: "two", idempotencyKey: "other",
      inputRevision: revision, inputDigest: "changed", now: 1101 })).toThrow("uncertain effects");
    expect(store.transaction(tx => tx.get("claims", "other").value)).toBeNull();
  });
  it("never rebinds invocation identity or steals an existing claim", async () => {
    const { protocol, input } = await setup();
    protocol.prepare(input);
    expect(() => protocol.prepare({ ...input, idempotencyKey: "new" })).toThrow("rebound");
    expect(() => protocol.prepare({ ...input, invocationId: "new" })).toThrow("already claimed");
  });
  it("rejects a changed ticket instead of writing a mismatched dispatch intent", async () => {
    const { store, protocol, input } = await setup();
    const ticket = protocol.prepare(input);
    expect(() => protocol.markDispatch({ ...ticket, attempt: { ...ticket.attempt, unit_key: "other" } }, "model", 1001))
      .toThrow("does not match");
    expect(store.transaction(tx => tx.get("dispatch_intents", "one").value)).toBeNull();
  });
});
