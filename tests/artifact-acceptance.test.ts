import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactRevisions } from "../src/lib/workflow/artifact-revisions.js";
import { ArtifactAcceptance, type ArtifactChange } from "../src/lib/workflow/artifact-acceptance.js";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import { TransactionalAttempts } from "../src/lib/workflow/transactional-attempts.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";
import { DurableBudgets } from "../src/lib/workflow/durable-budgets.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function setup(effect: "isolated" | "model" = "isolated") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-artifacts-"));
  roots.push(root);
  const file = path.join(root, "execution.sqlite");
  const store = await createSqliteExecutionStore(file);
  stores.push(store);
  const revisions = new ArtifactRevisions(path.join(root, "objects"));
  const protocol = new TransactionalAttempts(store);
  const inputRevision = protocol.setInputs("unit", 0, "input");
  const ticket = protocol.prepare({ unitKey: "unit", invocationId: "one", idempotencyKey: "key",
    inputRevision, inputDigest: "input", owner: "worker", now: 1000, ttlMs: 100 });
  const budgets = new DurableBudgets(store);
  if (effect === "model") {
    budgets.setLimit("model_tokens", 0, 1000);
    budgets.setLimit("model_calls", 0, 1);
    budgets.reserve("one", { model_tokens: 1000, model_calls: 1 });
  }
  protocol.markDispatch(ticket, effect, 1001);
  let now = 1002;
  const acceptance = new ArtifactAcceptance(store, revisions, () => now);
  const blob = await revisions.stage(Buffer.from("verified output"));
  const changes: ArtifactChange[] = [{ path: "paper.tex", previous_revision: 0, blob }];
  const grant = { unitKey: "unit", reads: [], writes: ["paper.tex"], owns: [] };
  return { root, file, store, revisions, protocol, ticket, acceptance, changes, grant, blob, budgets,
    setTime: (value: number) => { now = value; } };
}

describe("immutable artifact acceptance", () => {
  it("does not free uncertain model spending merely because artifacts were accepted", async () => {
    const { store, acceptance, ticket, changes, grant, budgets } = await setup("model");
    await acceptance.accept(ticket, changes, grant);
    expect(budgets.remaining("model_tokens")).toBe(0);
    expect(store.transaction(tx => tx.get("budget_reservations", "one").value)).toMatchObject({ status: "dispatched" });
    budgets.report("one", { model_tokens: null, model_calls: 1 });
    expect(budgets.remaining("model_tokens")).toBe(0);
    expect(() => budgets.voidBeforeDispatch("one")).toThrow("Cannot release");
  });
  it("recovers the real acceptance receipt after process death before acknowledgement", async () => {
    const { root, file, store, revisions, ticket, changes, grant } = await setup();
    store.close();
    const child = fork(fileURLToPath(new URL("./fixtures/execution-store-crash.mjs", import.meta.url)),
      [pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href,
        file, "acceptance_committed", path.join(root, "objects")],
      { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", bytes => { stderr += bytes; });
    const ended = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Acceptance child timed out: ${stderr}`)), 5000);
        child.once("message", () => { clearTimeout(timeout); resolve(); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
      });
    } finally { child.kill("SIGKILL"); await ended; }
    const reopened = await openSqliteExecutionStore(file);
    stores.push(reopened);
    const accepted = await new ArtifactAcceptance(reopened, revisions, () => 9999).accept(ticket, changes, grant);
    expect(accepted.accepted_at).toBe(new Date(1002).toISOString());
    expect(reopened.transaction(tx => tx.get("artifact_refs", "paper.tex").revision)).toBe(1);
    expect(reopened.transaction(tx => tx.read("events", "run"))).toHaveLength(1);
    expect(reopened.transaction(tx => tx.read<{ to: string }>("attempt_transitions", "unit").filter(e => e.value.to === "applied")))
      .toHaveLength(1);
  });
  it("accepts references, receipt and applied journal atomically without passing the objective", async () => {
    const { store, acceptance, ticket, changes, grant, blob, revisions } = await setup();
    const receipt = await acceptance.accept(ticket, changes, grant);
    expect((await revisions.read(blob)).toString()).toBe("verified output");
    store.transaction(tx => {
      expect(tx.get("acceptance_receipts", "one").value).toEqual(receipt);
      expect(tx.get("artifact_refs", "paper.tex")).toEqual({ revision: 1, value: { ...blob, invocation_id: "one" } });
      expect(tx.get("attempts", "one").value).toMatchObject({ status: "artifacts_accepted" });
      expect(tx.read<{ to: string }>("attempt_transitions", "unit").map(e => e.value.to)).toEqual(["prepared", "dispatched", "applied"]);
      expect(tx.get("units", "unit").value).toEqual({ input_digest: "input" });
    });
  });
  it("returns the identical receipt after restart and expired ownership, without replaying acceptance", async () => {
    const { file, store, revisions, acceptance, ticket, changes, grant } = await setup();
    const accepted = await acceptance.accept(ticket, changes, grant);
    store.close();
    const reopened = await openSqliteExecutionStore(file);
    stores.push(reopened);
    const resumed = new ArtifactAcceptance(reopened, revisions, () => 9999);
    expect(await resumed.accept(ticket, changes, grant)).toEqual(accepted);
    expect(reopened.transaction(tx => tx.get("artifact_refs", "paper.tex").revision)).toBe(1);
    expect(reopened.transaction(tx => tx.read("events", "run"))).toHaveLength(1);
  });
  it("rolls back all references and receipt when one output revision is stale", async () => {
    const { store, acceptance, ticket, changes, grant, blob } = await setup();
    store.transaction(tx => tx.put("artifact_refs", "z-other.tex", 0, { ...blob, invocation_id: "different" }));
    await expect(acceptance.accept(ticket, [...changes, { path: "z-other.tex", previous_revision: 0, blob }],
      { ...grant, writes: [...grant.writes, "z-other.tex"] })).rejects.toThrow("Stale artifact_refs");
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.tex").revision)).toBe(0);
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).toBeNull();
    expect(store.transaction(tx => tx.get("attempts", "one").value)).toMatchObject({ status: "dispatched" });
    expect(store.transaction(tx => tx.read("events", "run"))).toEqual([]);
  });
  it.each(["expired", "changed_inputs", "superseded"])("rejects %s workers without accepting artifacts", async reason => {
    const { store, acceptance, ticket, changes, grant, setTime, protocol } = await setup();
    if (reason === "expired") setTime(1100);
    if (reason === "changed_inputs") protocol.setInputs("unit", 1, "changed");
    if (reason === "superseded") store.transaction(tx => {
      const lease = tx.get<Record<string, unknown>>("leases", "unit");
      tx.put("leases", "unit", lease.revision, { ...lease.value, token: "new-token", generation: 2 });
    });
    await expect(acceptance.accept(ticket, changes, grant)).rejects.toThrow();
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.tex").value)).toBeNull();
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).toBeNull();
  });
  it("rejects undeclared, unsafe, duplicate and conflicting effects", async () => {
    const { acceptance, ticket, changes, grant } = await setup();
    await expect(acceptance.accept(ticket, changes, { ...grant, writes: [] })).rejects.toThrow("Undeclared");
    await expect(acceptance.accept(ticket, [...changes, changes[0]], grant)).rejects.toThrow("Duplicate");
    await expect(acceptance.accept(ticket, [{ ...changes[0], path: "../outside" }], grant)).rejects.toThrow();
    await expect(acceptance.accept(ticket, [{ ...changes[0], path: ".malaclaw/execution.sqlite" }], grant)).rejects.toThrow();
    for (const unsafe of ["./.malaclaw/execution.sqlite", "./paper.tex", "folder//paper.tex", "paper.tex/", ".", "folder\\paper.tex", "paper\0.tex"])
      await expect(acceptance.accept(ticket, [{ ...changes[0], path: unsafe }], { ...grant, writes: [unsafe] })).rejects.toThrow();
    await acceptance.accept(ticket, changes, grant);
    await expect(acceptance.accept(ticket, [{ ...changes[0], blob: null }], grant)).rejects.toThrow("conflicts");
  });
  it("never accepts missing or corrupt bytes", async () => {
    const { root, store, revisions, acceptance, ticket, changes, grant, blob } = await setup();
    const target = path.join(root, "objects", blob.digest);
    await fs.chmod(target, 0o600);
    await fs.writeFile(target, "corrupt content");
    await expect(revisions.stage(Buffer.from("verified output"))).rejects.toThrow("checksum");
    await expect(acceptance.accept(ticket, changes, grant)).rejects.toThrow("checksum");
    await fs.unlink(target);
    await expect(acceptance.accept(ticket, changes, grant)).rejects.toThrow();
    expect(store.transaction(tx => tx.get("acceptance_receipts", "one").value)).toBeNull();
  });
  it("records deletions as revision-preserving tombstones", async () => {
    const { store, acceptance, ticket, grant, blob } = await setup();
    store.transaction(tx => tx.put("artifact_refs", "paper.tex", 0, blob));
    await acceptance.accept(ticket, [{ path: "paper.tex", previous_revision: 1, blob: null }], grant);
    expect(store.transaction(tx => tx.get("artifact_refs", "paper.tex"))).toEqual({ revision: 2, value: null });
  });
  it("deduplicates bytes without replacing revisions and rejects blob symlinks", async () => {
    const { revisions, root, blob } = await setup();
    const target = path.join(root, "objects", blob.digest);
    const before = await fs.stat(target);
    expect(await revisions.stage(Buffer.from("verified output"))).toEqual(blob);
    expect((await fs.stat(target)).ino).toBe(before.ino);
    const external = path.join(root, "outside");
    await fs.writeFile(external, "verified output");
    await fs.unlink(target);
    await fs.symlink(external, target);
    await expect(revisions.read(blob)).rejects.toThrow();
    await expect(revisions.stage(Buffer.from("verified output"))).rejects.toThrow();
  });
});
