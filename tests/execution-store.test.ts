import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StoreConflictError } from "../src/lib/workflow/execution-store.js";
import { createSqliteExecutionStore, openSqliteExecutionStore } from "../src/lib/workflow/sqlite-execution-store.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function location() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "malaclaw-store-"));
  roots.push(root);
  return path.join(root, "execution.sqlite");
}

describe("transactional execution store", () => {
  it("does not execute or replay a callback when another process holds the writer transaction", async () => {
    const file = await location();
    const store = await createSqliteExecutionStore(file);
    const child = fork(fileURLToPath(new URL("./fixtures/execution-store-crash.mjs", import.meta.url)),
      [pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href, file, "uncommitted"],
      { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", data => { stderr += data; });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(stderr || "Writer child timed out")), 5000);
        child.once("message", () => { clearTimeout(timeout); resolve(); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
      });
      let called = false;
      expect(() => store.transaction(() => { called = true; })).toThrow(/locked|busy/);
      expect(called).toBe(false);
    } finally { child.kill("SIGKILL"); await exited; store.close(); }
  });

  it.each(["uncommitted", "committed"])("recovers after SIGKILL at %s boundary", async (phase) => {
    const file = await location();
    const initialized = await createSqliteExecutionStore(file);
    initialized.close();
    const moduleUrl = pathToFileURL(path.resolve("dist/lib/workflow/sqlite-execution-store.js")).href;
    const child = fork(fileURLToPath(new URL("./fixtures/execution-store-crash.mjs", import.meta.url)),
      [moduleUrl, file, phase], { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr!.on("data", data => { stderr += data; });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (_code, signal) => signal === "SIGKILL" ? resolve() : reject(new Error(stderr)));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Crash fixture timed out: ${stderr}`)), 5000);
        child.once("message", () => { clearTimeout(timeout); resolve(); });
        child.once("exit", () => { clearTimeout(timeout); reject(new Error(stderr)); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
      });
    } finally { child.kill("SIGKILL"); await exited; }
    const recovered = await openSqliteExecutionStore(file);
    try {
      recovered.transaction(tx => {
        const expectedRevision = phase === "committed" ? 1 : 0;
        expect(tx.get("artifact_refs", "paper").revision).toBe(expectedRevision);
        expect(tx.get("acceptance_receipts", "invocation").revision).toBe(expectedRevision);
        expect(tx.read("events", "run")).toHaveLength(expectedRevision);
      });
    } finally { recovered.close(); }
  });

  it("fails closed on corrupt and unsupported stores rather than reinitializing", async () => {
    const file = await location();
    await fs.writeFile(file, "not sqlite");
    await expect(openSqliteExecutionStore(file)).rejects.toThrow();
    expect(await fs.readFile(file, "utf8")).toBe("not sqlite");
    const other = await location();
    const store = await createSqliteExecutionStore(other);
    store.close();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(other);
    db.exec("PRAGMA user_version = 999");
    db.close();
    await expect(openSqliteExecutionStore(other)).rejects.toThrow("explicit migration");
  });

  it("commits related records and journal entries together and survives reopen", async () => {
    const file = await location();
    const store = await createSqliteExecutionStore(file);
    store.transaction(tx => {
      tx.put("claims", "key", 0, { invocation: "a" });
      tx.put("attempts", "a", 0, { state: "prepared" });
      tx.append("attempt_transitions", "unit", { invocation: "a", state: "prepared" });
    });
    store.close();
    const reopened = await openSqliteExecutionStore(file);
    try {
      reopened.transaction(tx => {
        expect(tx.get("claims", "key")).toEqual({ revision: 1, value: { invocation: "a" } });
        expect(tx.get("attempts", "a").value).toEqual({ state: "prepared" });
        expect(tx.read("attempt_transitions", "unit")).toHaveLength(1);
      });
    } finally { reopened.close(); }
  });
  it("rolls back every record and event when a callback fails", async () => {
    const store = await createSqliteExecutionStore(await location());
    try {
      expect(() => store.transaction(tx => {
        tx.put("leases", "unit", 0, { generation: 1 });
        tx.append("events", "run", { type: "acquired" });
        throw new Error("injected fault");
      })).toThrow("injected fault");
      store.transaction(tx => {
        expect(tx.get("leases", "unit")).toEqual({ revision: 0, value: null });
        expect(tx.read("events", "run")).toEqual([]);
      });
    } finally { store.close(); }
  });
  it("fences stale writers across connections, including delete/recreate ABA", async () => {
    const file = await location();
    const first = await createSqliteExecutionStore(file);
    const second = await openSqliteExecutionStore(file);
    try {
      first.transaction(tx => tx.put("leases", "unit", 0, { token: "a" }));
      const stale = second.transaction(tx => tx.get("leases", "unit"));
      first.transaction(tx => tx.put("leases", "unit", 1, null));
      first.transaction(tx => tx.put("leases", "unit", 2, { token: "b" }));
      expect(() => second.transaction(tx => tx.put("leases", "unit", stale.revision, null)))
        .toThrow(StoreConflictError);
      expect(first.transaction(tx => tx.get("leases", "unit"))).toEqual({ revision: 3, value: { token: "b" } });
    } finally { first.close(); second.close(); }
  });
  it("cannot create on diagnostic open or overwrite on initialization", async () => {
    const file = await location();
    await expect(openSqliteExecutionStore(file)).rejects.toThrow();
    await expect(fs.stat(file)).rejects.toThrow();
    const store = await createSqliteExecutionStore(file);
    store.close();
    await expect(createSqliteExecutionStore(file)).rejects.toThrow();
    const reopened = await openSqliteExecutionStore(file);
    reopened.close();
  });
  it("rejects asynchronous transactions and escaped transaction handles", async () => {
    const store = await createSqliteExecutionStore(await location());
    try {
      let escaped: Parameters<Parameters<typeof store.transaction>[0]>[0] | undefined;
      store.transaction(tx => { escaped = tx; });
      expect(() => escaped!.put("units", "u", 0, {})).toThrow("inactive");
      expect(() => store.transaction(tx => {
        tx.put("units", "u", 0, {});
        return Promise.resolve("not allowed");
      })).toThrow("synchronous");
      expect(store.transaction(tx => tx.get("units", "u").revision)).toBe(0);
    } finally { store.close(); }
  });
  it("rejects unserializable values without partial state", async () => {
    const store = await createSqliteExecutionStore(await location());
    try {
      for (const value of [undefined, { secret: undefined }, { value: NaN }, { value: BigInt(1) }]) {
        expect(() => store.transaction(tx => tx.put("units", "u", 0, value))).toThrow();
      }
      expect(store.transaction(tx => tx.get("units", "u").revision)).toBe(0);
    } finally { store.close(); }
  });
  it("keeps stream order and cursor filtering scoped to the requested key", async () => {
    const store = await createSqliteExecutionStore(await location());
    try {
      store.transaction(tx => {
        tx.append("events", "one", { n: 1 });
        tx.append("events", "two", { n: 2 });
        tx.append("events", "one", { n: 3 });
      });
      expect(store.transaction(tx => tx.read("events", "one", 1)))
        .toEqual([{ sequence: 3, key: "one", value: { n: 3 } }]);
    } finally { store.close(); }
  });
});
