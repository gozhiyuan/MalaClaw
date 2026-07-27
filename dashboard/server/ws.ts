import type { WebSocket } from "ws";
import {
  createDashboardEvent,
  EventLog,
  type DashboardEvent,
  type DashboardEventMeta,
} from "./events/types.js";

const clients = new Set<WebSocket>();

/** Bounded replay buffer so a reconnecting tab can ask for what it missed. */
export const eventLog = new EventLog();

export function addClient(ws: WebSocket): void {
  clients.add(ws);
  ws.on("close", () => clients.delete(ws));
}

/**
 * Broadcast an event to every connected client.
 *
 * Accepts the historical `{ type, ...fields }` shape and wraps it in a
 * versioned envelope. Payload fields are still mirrored at the top level, so
 * existing clients reading `event.projectId` keep working unchanged.
 */
export function broadcast(
  event: { type: string; [key: string]: unknown },
  meta: DashboardEventMeta = {},
): DashboardEvent {
  const { type, ...payload } = event;
  const envelope = createDashboardEvent(type, payload, {
    // Common ids are promoted out of the payload when present, so consumers can
    // filter by project or run without knowing each event's payload shape.
    projectId: typeof payload.projectId === "string" ? payload.projectId : meta.projectId,
    runId: typeof payload.runId === "string" ? payload.runId : meta.runId,
    unitId: typeof payload.unitId === "string" ? payload.unitId : meta.unitId,
  });

  eventLog.append(envelope);

  const data = JSON.stringify(envelope);
  for (const ws of clients) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
  return envelope;
}

export function getClientCount(): number {
  return clients.size;
}
