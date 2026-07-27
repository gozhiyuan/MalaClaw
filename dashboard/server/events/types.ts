/**
 * Versioned dashboard event envelope (UI-0.4).
 *
 * Events were previously ad-hoc `{ type, ...fields }` objects with no version,
 * no id, and no timestamp — which makes reconnect-and-replay impossible: a
 * client that misses events while disconnected has no way to ask for the gap.
 *
 * The envelope is deliberately BACKWARD COMPATIBLE. Payload fields are mirrored
 * at the top level alongside the new metadata, so the existing client (which
 * reads `event.type`, `event.projectId`, `event.teamId`) keeps working while
 * new consumers can rely on `version`, `id`, `timestamp` and `payload`.
 */

export const DASHBOARD_EVENT_VERSION = 1 as const;

export type DashboardEventMeta = {
  projectId?: string;
  runId?: string;
  unitId?: string;
};

export type DashboardEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> = {
  version: typeof DASHBOARD_EVENT_VERSION;
  /** Monotonic cursor within this server process. */
  id: number;
  /** ISO 8601. */
  timestamp: string;
  type: string;
  payload: TPayload;
} & DashboardEventMeta & Record<string, unknown>;

let nextId = 1;

/** Test seam: reset the cursor so ids are deterministic per test. */
export function resetEventCursor(): void {
  nextId = 1;
}

export function createDashboardEvent<TPayload extends Record<string, unknown>>(
  type: string,
  payload: TPayload = {} as TPayload,
  meta: DashboardEventMeta = {},
): DashboardEvent<TPayload> {
  const defined = <T extends object>(object: T): Partial<T> =>
    Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as Partial<T>;

  return {
    // Legacy consumers read payload fields off the top level; keep mirroring
    // them, but let the envelope fields win on any name collision.
    ...payload,
    ...defined(meta),
    version: DASHBOARD_EVENT_VERSION,
    id: nextId++,
    timestamp: new Date().toISOString(),
    type,
    payload,
  } as DashboardEvent<TPayload>;
}

export function isDashboardEvent(value: unknown): value is DashboardEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<DashboardEvent>;
  return event.version === DASHBOARD_EVENT_VERSION
    && typeof event.id === "number"
    && typeof event.timestamp === "string"
    && typeof event.type === "string"
    && typeof event.payload === "object" && event.payload !== null;
}

/**
 * Bounded in-memory replay buffer.
 *
 * A reconnecting client sends the last id it saw; the server returns everything
 * after it. The buffer is intentionally small and in-process: `events.jsonl` in
 * each workspace remains the durable record, and this only has to cover a
 * browser tab reconnecting, not a server restart.
 */
export class EventLog {
  private readonly buffer: DashboardEvent[] = [];

  constructor(private readonly capacity = 500) {}

  append(event: DashboardEvent): void {
    this.buffer.push(event);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
  }

  /** Events newer than `cursor`. Omitting the cursor returns the whole buffer. */
  since(cursor?: number): DashboardEvent[] {
    if (cursor === undefined) return [...this.buffer];
    return this.buffer.filter((event) => event.id > cursor);
  }

  /** Highest id currently retained, or 0 when empty. */
  get latestId(): number {
    return this.buffer.at(-1)?.id ?? 0;
  }

  /**
   * True when `cursor` is older than everything retained, meaning the client
   * missed events the buffer has already dropped and must re-fetch a snapshot
   * rather than trust an incremental replay.
   */
  hasGap(cursor: number): boolean {
    const oldest = this.buffer[0];
    if (!oldest) return false;
    return cursor > 0 && cursor < oldest.id - 1;
  }

  get size(): number {
    return this.buffer.length;
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
