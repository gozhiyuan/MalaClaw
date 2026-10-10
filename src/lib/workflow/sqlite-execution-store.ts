import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync as Database } from "node:sqlite";
import {
  executionBuckets, executionStreams, StoreConflictError,
  type ExecutionBucket, type ExecutionStore, type ExecutionStream, type ExecutionTransaction,
  type StoredEvent, type StoredRecord,
} from "./execution-store.js";

const format = "malaclaw-execution-v1";
const schema = `
  CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  INSERT INTO metadata VALUES ('format', '${format}');
  CREATE TABLE records (
    bucket TEXT NOT NULL, key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0), value TEXT,
    PRIMARY KEY (bucket, key)
  ) STRICT;
  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    stream TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL
  ) STRICT;
  CREATE INDEX event_cursor ON events(stream, key, sequence);
  PRAGMA user_version = 1;
`;

function encode(value: unknown): string {
  const ancestors = new Set<object>();
  function check(item: unknown): void {
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || item === null) throw new Error("Execution value must be lossless JSON");
    if (ancestors.has(item)) throw new Error("Execution value must not contain cycles");
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
      throw new Error("Execution value must contain only JSON objects");
    if (Object.getOwnPropertySymbols(item).length) throw new Error("Execution value must not contain symbols");
    ancestors.add(item);
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) check(item[i]);
    } else {
      for (const entry of Object.values(item)) check(entry);
    }
    ancestors.delete(item);
  }
  check(value);
  return JSON.stringify(value);
}

function keyCheck(key: string): void {
  if (typeof key !== "string" || !key.length || key.length > 4096 || key.includes("\0"))
    throw new Error("Invalid execution record key");
}
function integer(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid execution revision or cursor");
}
function validateFormat(db: Database): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const found = db.prepare("SELECT value FROM metadata WHERE key = 'format'").get()?.value;
  if (version !== 1 || found !== format) throw new Error("Unsupported execution store format; explicit migration required");
  const integrity = db.prepare("PRAGMA quick_check").all();
  if (integrity.length !== 1 || integrity[0].quick_check !== "ok") throw new Error("Execution store integrity check failed");
}

class SqliteExecutionStore implements ExecutionStore {
  private closed = false;
  private transacting = false;
  constructor(private readonly db: Database) {}

  transaction<T>(body: (tx: ExecutionTransaction) => T): T {
    if (this.closed) throw new Error("Execution store is closed");
    if (this.transacting) throw new Error("Nested execution transactions are not allowed");
    // Writer serialization occurs before running the callback. A busy error must
    // not cause an adapter to replay a callback with potentially external effects.
    this.db.exec("BEGIN IMMEDIATE");
    this.transacting = true;
    let active = true;
    const guard = () => { if (!active) throw new Error("Execution transaction is inactive"); };
    const get = <V>(bucket: ExecutionBucket, key: string): StoredRecord<V> => {
      guard(); keyCheck(key);
      if (!executionBuckets.includes(bucket)) throw new Error("Invalid execution bucket");
      const row = this.db.prepare("SELECT revision, value FROM records WHERE bucket = ? AND key = ?").get(bucket, key);
      if (!row) return { revision: 0, value: null };
      const revision = Number(row.revision);
      integer(revision);
      return { revision, value: row.value === null ? null : JSON.parse(String(row.value)) as V };
    };
    const tx: ExecutionTransaction = {
      get,
      list: <V>(bucket: ExecutionBucket): Array<StoredRecord<V> & { key: string }> => {
        guard();
        if (!executionBuckets.includes(bucket)) throw new Error("Invalid execution bucket");
        return this.db.prepare("SELECT key, revision, value FROM records WHERE bucket = ? ORDER BY key")
          .all(bucket).map(row => {
            const revision = Number(row.revision);
            integer(revision);
            return { key: String(row.key), revision, value: row.value === null ? null : JSON.parse(String(row.value)) as V };
          });
      },
      put: (bucket, key, expectedRevision, value) => {
        const current = get(bucket, key);
        integer(expectedRevision);
        if (current.revision !== expectedRevision)
          throw new StoreConflictError(bucket, key, expectedRevision, current.revision);
        const revision = current.revision + 1;
        integer(revision);
        const json = value === null ? null : encode(value);
        this.db.prepare(`INSERT INTO records (bucket, key, revision, value) VALUES (?, ?, ?, ?)
          ON CONFLICT(bucket, key) DO UPDATE SET revision = excluded.revision, value = excluded.value`)
          .run(bucket, key, revision, json);
        return revision;
      },
      append: (stream, key, value) => {
        guard(); keyCheck(key);
        if (!executionStreams.includes(stream)) throw new Error("Invalid execution stream");
        const result = this.db.prepare("INSERT INTO events (stream, key, value) VALUES (?, ?, ?)")
          .run(stream, key, encode(value));
        const sequence = Number(result.lastInsertRowid);
        integer(sequence);
        return sequence;
      },
      read: <V>(stream: ExecutionStream, key: string, afterSequence = 0): StoredEvent<V>[] => {
        guard(); keyCheck(key); integer(afterSequence);
        if (!executionStreams.includes(stream)) throw new Error("Invalid execution stream");
        return this.db.prepare("SELECT sequence, key, value FROM events WHERE stream = ? AND key = ? AND sequence > ? ORDER BY sequence")
          .all(stream, key, afterSequence).map(row => ({ sequence: Number(row.sequence),
            key: String(row.key), value: JSON.parse(String(row.value)) as V }));
      },
    };
    try {
      const result = body(tx);
      if (result !== null && (typeof result === "object" || typeof result === "function")
        && typeof (result as { then?: unknown }).then === "function") {
        // Consume a rejection without allowing a late transaction operation.
        void Promise.resolve(result).catch(() => {});
        throw new Error("Execution transaction callback must be synchronous");
      }
      active = false;
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      active = false;
      this.db.exec("ROLLBACK");
      throw error;
    } finally { this.transacting = false; }
  }

  close(): void {
    if (this.transacting) throw new Error("Cannot close an active execution transaction");
    if (!this.closed) { this.db.close(); this.closed = true; }
  }
}

async function connect(file: string, create: boolean): Promise<ExecutionStore> {
  if (!path.isAbsolute(file)) throw new Error("Execution store requires an absolute file path");
  // Lazy import preserves file-backend compatibility on older Node 22 builds.
  // This adapter is not selected implicitly by engine/CLI code.
  const { DatabaseSync } = await import("node:sqlite");
  if (create) {
    const reservation = await fs.open(file, "wx", 0o600);
    await reservation.close();
  } else {
    // Read-only validation never creates a missing diagnostic target.
    const reader = new DatabaseSync(file, { readOnly: true });
    try { validateFormat(reader); } finally { reader.close(); }
  }
  let db: Database | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal"
      || db.prepare("PRAGMA synchronous").get()?.synchronous !== 2)
      throw new Error("Execution store requires WAL and FULL durability");
    if (create) {
      db.exec("BEGIN IMMEDIATE");
      try { db.exec(schema); db.exec("COMMIT"); }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    validateFormat(db);
    if (create) {
      const directory = await fs.open(path.dirname(file), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
    return new SqliteExecutionStore(db);
  } catch (error) {
    db?.close();
    // Leave a failed initialization visible. Never reinterpret it as a legacy
    // run or overwrite it with a fresh store on retry.
    throw error;
  }
}

export const createSqliteExecutionStore = (file: string): Promise<ExecutionStore> => connect(file, true);
export const openSqliteExecutionStore = (file: string): Promise<ExecutionStore> => connect(file, false);
