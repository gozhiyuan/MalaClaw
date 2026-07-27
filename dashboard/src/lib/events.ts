/**
 * Client-side dashboard event envelope (UI-0.4).
 *
 * Mirrors `server/events/types.ts`. Kept as a separate small module rather than
 * imported across the server/client boundary so the SPA bundle never pulls in
 * server code.
 */

export const DASHBOARD_EVENT_VERSION = 1 as const;

export type DashboardEvent<TPayload extends Record<string, unknown> = Record<string, unknown>> = {
  version: typeof DASHBOARD_EVENT_VERSION;
  id: number;
  timestamp: string;
  type: string;
  projectId?: string;
  runId?: string;
  unitId?: string;
  payload: TPayload;
} & Record<string, unknown>;

export function isDashboardEvent(value: unknown): value is DashboardEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Partial<DashboardEvent>;
  return event.version === DASHBOARD_EVENT_VERSION
    && typeof event.id === "number"
    && typeof event.timestamp === "string"
    && typeof event.type === "string";
}

/**
 * Parse a WebSocket message.
 *
 * Legacy unversioned events are still accepted and normalized, so a browser
 * tab left open across a server upgrade — or a stale server — keeps working
 * instead of silently dropping every event.
 */
export function parseDashboardEvent(raw: string): DashboardEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (isDashboardEvent(value)) return value;

  if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") {
    const legacy = value as { type: string } & Record<string, unknown>;
    const { type, ...payload } = legacy;
    return {
      ...legacy,
      version: DASHBOARD_EVENT_VERSION,
      id: 0, // unknown position: callers must not treat this as a usable cursor
      timestamp: new Date().toISOString(),
      type,
      payload,
    };
  }
  return null;
}

/**
 * Tracks the highest event id seen so a reconnect can request only the gap.
 *
 * A returned `gap: true` means ids were skipped, so an incremental replay is
 * not trustworthy and the caller should re-fetch a full snapshot.
 */
export class EventCursor {
  private lastId = 0;

  get value(): number {
    return this.lastId;
  }

  /** Record an event. Returns whether it revealed a gap in the id sequence. */
  observe(event: DashboardEvent): { gap: boolean } {
    // id 0 marks a legacy event with no usable position; never treat it as a
    // cursor move, and never report a gap from it.
    if (event.id === 0) return { gap: false };
    const expected = this.lastId + 1;
    const gap = this.lastId > 0 && event.id > expected;
    if (event.id > this.lastId) this.lastId = event.id;
    return { gap };
  }

  reset(): void {
    this.lastId = 0;
  }
}
