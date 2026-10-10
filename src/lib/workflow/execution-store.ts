/** Persistence boundary, not a scheduler. Transactions must be synchronous:
 * never dispatch a provider or materialize workspace files inside one. */
export const executionBuckets = [
  "runs", "units", "attempts", "dispatch_intents", "leases", "artifact_refs",
  "acceptance_receipts", "approvals", "budget_reservations", "usage", "controls",
  "checkpoints", "claims", "observations", "verifications",
] as const;
export type ExecutionBucket = typeof executionBuckets[number];
export const executionStreams = ["events", "attempt_transitions"] as const;
export type ExecutionStream = typeof executionStreams[number];
export type StoredRecord<T = unknown> = { revision: number; value: T | null };
export type StoredEvent<T = unknown> = { sequence: number; key: string; value: T };

export class StoreConflictError extends Error {
  constructor(readonly bucket: ExecutionBucket, readonly key: string,
    readonly expected: number, readonly actual: number) {
    super(`Stale ${bucket} record ${key}: expected revision ${expected}, found ${actual}`);
    this.name = "StoreConflictError";
  }
}

export interface ExecutionTransaction {
  get<T = unknown>(bucket: ExecutionBucket, key: string): StoredRecord<T>;
  list<T = unknown>(bucket: ExecutionBucket): Array<StoredRecord<T> & { key: string }>;
  /** Null is a tombstone, never a generation reset. Absent records have revision 0. */
  put(bucket: ExecutionBucket, key: string, expectedRevision: number, value: unknown): number;
  append(stream: ExecutionStream, key: string, value: unknown): number;
  read<T = unknown>(stream: ExecutionStream, key: string, afterSequence?: number): StoredEvent<T>[];
}

export interface ExecutionStore {
  transaction<T>(body: (tx: ExecutionTransaction) => T): T;
  close(): void;
}
