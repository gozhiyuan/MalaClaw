import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FlowState, PendingApproval } from "../src/lib/workflow/state.js";
import { TransactionalApprovals } from "../src/lib/workflow/transactional-approvals.js";
import { TransactionalFlowPersistence } from "../src/lib/workflow/transactional-flow-persistence.js";
import { TransactionalAttempts } from "../src/lib/workflow/transactional-attempts.js";
import { ArtifactRevisions } from "../src/lib/workflow/artifact-revisions.js";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";
import type { ExecutionStore } from "../src/lib/workflow/execution-store.js";

const roots: string[] = [];
const stores: ExecutionStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
async function setup(artifacts = ["outline.md"]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-accepted-review-"));
  roots.push(root);
  const file = path.join(root, "execution.sqlite");
  const store = await createSqliteExecutionStore(file);
  stores.push(store);
  const revisions = new ArtifactRevisions(path.join(root, "objects"));
  const blob = await revisions.stage(Buffer.from("accepted outline"));
  store.transaction(tx => tx.put("artifact_refs", "outline.md", 0, { ...blob, invocation_id: "bootstrap" }));
  const repository = new TransactionalFlowPersistence(store);
  const state = FlowState.parse({ workflowHash: "workflow", irVersion: 2,
    units: { outline: { status: "succeeded" }, draft: {} }, updatedAt: "initial" });
  await repository.save(state);
  const service = new TransactionalApprovals(store, revisions, root);
  const request = (request?: PendingApproval["request"]) => service.request(PendingApproval.parse({
    id: "review-one", stageId: "outline", artifacts, request }), state.generation);
  return { root, file, store, revisions, blob, repository, state, service, request };
}

describe("accepted revision-bound operator approval", () => {
  it("cannot resurrect an older approval after a newer question was rejected", async () => {
    const { repository, service, request } = await setup();
    const first = request();
    const approved = await service.decide(first.id, 1, (await repository.load())!.generation, { outcome: "approve" });
    const oldReference = approved.state.units.outline.acceptedApproval;
    const second = service.request(PendingApproval.parse({ id: "review-two", stageId: "outline", artifacts: ["outline.md"] }), approved.state.generation);
    const rejected = await service.decide(second.id, 1, (await repository.load())!.generation, { outcome: "reject" });
    rejected.state.units.outline.approvalGranted = true;
    rejected.state.units.outline.acceptedApproval = oldReference;
    await expect(repository.save(rejected.state)).rejects.toThrow("does not match");
    expect((await repository.load())!.units.outline.approvalGranted).toBe(false);
    expect(service.read(first.id)!.record.status).toBe("approve");
  });

  it.each(["uncommitted", "committed"])("recovers approval, run gate and event together after SIGKILL at %s boundary", async phase => {
    const { root, file, repository, service, request } = await setup();
    const pending = request();
    const paused = (await repository.load())!;
    const moduleUrl = pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href;
    const child = fork(fileURLToPath(new URL("./fixtures/approval-crash.mjs", import.meta.url)),
      [moduleUrl, file, root, phase, String(paused.generation)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    void exited.catch(() => {});
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Crash fixture timed out: ${stderr}`)), 5000);
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("message", () => { clearTimeout(timeout); resolve(); });
      });
    } finally { child.kill("SIGKILL"); await exited; }
    const recovered = (await repository.load())!;
    const decisions = (await repository.events()).filter(event => event.type === "accepted_review_decided");
    if (phase === "uncommitted") {
      expect(recovered).toEqual(paused);
      expect(service.read(pending.id)!.record.status).toBe("pending");
      expect(decisions).toEqual([]);
    } else {
      expect(recovered.pendingApprovals).toEqual([]);
      expect(recovered.units.outline.acceptedApproval?.revision).toBe(2);
      expect(service.read(pending.id)!.record.status).toBe("approve");
      expect(decisions).toHaveLength(1);
    }
  });

  it("withdraws a stale question explicitly before binding a replacement revision", async () => {
    const { store, blob, repository, service, request } = await setup();
    const pending = request();
    const paused = (await repository.load())!;
    store.transaction(tx => tx.put("artifact_refs", "outline.md", 1, { ...blob, invocation_id: "new" }));
    const withdrawn = service.withdraw(pending.id, 1, paused.generation, "Outline was revised");
    expect(withdrawn.units.outline.approvalGranted).toBe(false);
    expect(service.read(pending.id)!.record.status).toBe("withdrawn");
    const replacement = service.request(PendingApproval.parse({ id: "review-two", stageId: "outline", artifacts: ["outline.md"] }), withdrawn.generation);
    expect(replacement.acceptedReviewSnapshot!.entries[0].revision).toBe(2);
    const approved = await service.decide(replacement.id, 1, (await repository.load())!.generation, { outcome: "approve" });
    expect(approved.state.units.outline.acceptedApproval?.id).toBe("review-two");
  });

  it("rolls back decision, gate release and event if the final event write fails", async () => {
    const { store, repository, service, request } = await setup();
    const pending = request();
    const before = (await repository.load())!;
    const transact = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementation(body => transact(tx => body(new Proxy(tx, {
      get(target, key) {
        if (key === "append") return (stream: "events" | "attempt_transitions", eventKey: string, value: { type?: string }) => {
          if (value.type === "accepted_review_decided") throw new Error("simulated event failure");
          return target.append(stream, eventKey, value);
        };
        return Reflect.get(target, key);
      },
    }))));
    await expect(service.decide(pending.id, 1, before.generation, { outcome: "approve" })).rejects.toThrow("simulated event failure");
    expect(await repository.load()).toEqual(before);
    expect(service.read(pending.id)!.record.status).toBe("pending");
    expect((await repository.events()).some(event => event.type === "accepted_review_decided")).toBe(false);
  });

  it("rechecks catalog changes occurring during isolated response validation", async () => {
    const { store, blob, revisions, repository, service, request } = await setup();
    const pending = request();
    const paused = (await repository.load())!;
    const read = revisions.read.bind(revisions);
    vi.spyOn(revisions, "read").mockImplementationOnce(async reference => {
      const bytes = await read(reference);
      store.transaction(tx => tx.put("artifact_refs", "outline.md", 1, { ...blob, invocation_id: "racing-writer" }));
      return bytes;
    });
    await expect(service.decide(pending.id, 1, paused.generation, { outcome: "approve" })).rejects.toThrow("revisions changed");
    expect(await repository.load()).toEqual(paused);
    expect(service.read(pending.id)!.record.status).toBe("pending");
  });

  it("commits a decision, gate release and run event together, then survives reopen", async () => {
    const { store, file, repository, service, request, revisions, root } = await setup();
    const pending = request();
    const paused = (await repository.load())!;
    const protocol = new TransactionalAttempts(store);
    const inputRevision = protocol.setInputs("draft", 0, "draft input");
    const input = { unitKey: "draft", invocationId: "draft-one", idempotencyKey: "draft-key",
      inputRevision, inputDigest: "draft input", owner: "worker", now: Date.now(), ttlMs: 10000 };
    expect(() => protocol.prepare(input)).toThrow("awaiting review");
    const result = await service.decide(pending.id, pending.acceptedApprovalRevision!, paused.generation, { outcome: "approve" });
    expect(result.state.pendingApprovals).toEqual([]);
    expect(result.state.units.outline.acceptedApproval).toMatchObject({ id: pending.id, revision: 2 });
    expect(result.response.reviewed_artifact_hashes["outline.md"]).toMatch(/^sha256:/);
    expect(protocol.prepare(input).attempt.status).toBe("prepared");
    store.close(); stores.splice(stores.indexOf(store), 1);
    const reopened = await openSqliteExecutionStore(file); stores.push(reopened);
    const recovered = new TransactionalApprovals(reopened, revisions, root);
    expect(recovered.read(pending.id)).toMatchObject({ revision: 2, record: { status: "approve", response: { outcome: "approve" } } });
    expect((await new TransactionalFlowPersistence(reopened).events()).filter(event => event.type === "accepted_review_decided")).toHaveLength(1);
  });

  it.each(["same-bytes", "delete-recreate", "new-glob", "changed"])("refuses a %s revision change without partially releasing the gate", async fault => {
    const { store, blob, repository, service, request } = await setup(["outline.md", "notes/*.md"]);
    const pending = request();
    const paused = (await repository.load())!;
    store.transaction(tx => {
      if (fault === "new-glob") tx.put("artifact_refs", "notes/new.md", 0, { ...blob, invocation_id: "other" });
      else if (fault === "delete-recreate") {
        tx.put("artifact_refs", "outline.md", 1, null);
        tx.put("artifact_refs", "outline.md", 2, { ...blob, invocation_id: "other" });
      } else tx.put("artifact_refs", "outline.md", 1, { ...blob,
        ...(fault === "changed" ? { digest: "a".repeat(64) } : {}), invocation_id: "other" });
    });
    await expect(service.decide(pending.id, 1, paused.generation, { outcome: "approve" })).rejects.toThrow("revisions changed");
    expect(await repository.load()).toEqual(paused);
    expect(service.read(pending.id)!.record.status).toBe("pending");
  });

  it("checks the accepted approval again before a subsequent dispatch", async () => {
    const { store, blob, repository, service, request } = await setup();
    const pending = request();
    await service.decide(pending.id, 1, (await repository.load())!.generation, { outcome: "approve" });
    const protocol = new TransactionalAttempts(store);
    const revision = protocol.setInputs("draft", 0, "input");
    const ticket = protocol.prepare({ unitKey: "draft", invocationId: "draft", idempotencyKey: "key",
      inputRevision: revision, inputDigest: "input", owner: "worker", now: 1000, ttlMs: 100 });
    store.transaction(tx => tx.put("artifact_refs", "outline.md", 1, { ...blob, invocation_id: "new" }));
    expect(() => protocol.markDispatch(ticket, "isolated", 1001)).toThrow("new human decision");
    expect(store.transaction(tx => tx.get("dispatch_intents", "draft").value)).toBeNull();
  });

  it("does not accept flag-only grants, forged hashes or duplicate question identities", async () => {
    const { repository, state, service, request } = await setup();
    state.units.outline.approvalGranted = true;
    await expect(repository.save(state)).rejects.toThrow("revision-bound decision");
    const pending = request();
    const paused = (await repository.load())!;
    await expect(service.decide(pending.id, 1, paused.generation, { outcome: "approve",
      reviewed_artifact_hashes: { "outline.md": "sha256:forged" } })).rejects.toThrow("do not match");
    expect(() => service.request(PendingApproval.parse({ id: pending.id, stageId: "outline", artifacts: [] }), paused.generation))
      .toThrow("already used");
  });

  it("validates structured responses using accepted schemas, never canonical replacements", async () => {
    const { root, store, revisions, repository, service, request } = await setup();
    const schema = await revisions.stage(Buffer.from(JSON.stringify({ type: "object", required: ["ok"], properties: { ok: { const: true } } })));
    store.transaction(tx => tx.put("artifact_refs", "schemas/answer.json", 0, { ...schema, invocation_id: "bootstrap" }));
    await fs.mkdir(path.join(root, "schemas"));
    await fs.writeFile(path.join(root, "schemas/answer.json"), '{}');
    const pending = request({ question: "Accept?", response_schema_ref: "schemas/answer.json", related_artifacts: [] });
    const paused = (await repository.load())!;
    await expect(service.decide(pending.id, 1, paused.generation, { outcome: "approve", structured: { ok: false } }))
      .rejects.toThrow("does not satisfy");
    expect(service.read(pending.id)!.record.status).toBe("pending");
    expect((await service.decide(pending.id, 1, paused.generation, { outcome: "approve", structured: { ok: true } })).state.units.outline.approvalGranted).toBe(true);
  });

  it.each(["revise", "reject"] as const)("records %s without manufacturing an approval", async outcome => {
    const { repository, service, request } = await setup();
    const pending = request();
    const result = await service.decide(pending.id, 1, (await repository.load())!.generation, { outcome, feedback: "Fix the reasoning" });
    expect(result.state.units.outline.approvalGranted).toBe(false);
    expect(result.state.units.outline.acceptedApproval).toBeUndefined();
    expect(result.state.units.outline.status).toBe(outcome === "revise" ? "pending" : "failed");
    expect(service.read(pending.id)!.record.response?.feedback).toBe("Fix the reasoning");
  });
});
