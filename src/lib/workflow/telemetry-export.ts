import type { FlowEvent } from "./state.js";

/**
 * Optional telemetry is a lossy projection of authoritative local events.
 * Prompts, artifact content, error stacks, credentials, and arbitrary event
 * metadata are deliberately excluded from the export boundary.
 */
export type TelemetryRecord = {
  name: string;
  timestamp: string;
  attributes: Record<string, string | number | boolean>;
};

/** A stable machine reason code: lowercase snake_case, no spaces or values. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const ALLOWED_EVENT_TYPES = new Set([
  "unit_started", "unit_succeeded", "unit_failed", "unit_attempt_failed",
  "unit_skipped", "flow_paused_blocker", "flow_review_queued", "remote_job_pending",
  "flow_cancelled_operator", "flow_paused_operator", "run_limit_reached",
]);

export function toTelemetryRecord(event: FlowEvent): TelemetryRecord | null {
  if (!ALLOWED_EVENT_TYPES.has(event.type)) return null;
  const attributes: TelemetryRecord["attributes"] = { "malaclaw.event_type": event.type };
  if (typeof event.key === "string") attributes["malaclaw.unit_key"] = event.key;
  for (const [source, target] of [["requestedRuntime", "malaclaw.runtime.requested"], ["actualRuntime", "malaclaw.runtime.actual"], ["requestedModel", "malaclaw.model.requested"], ["actualModel", "malaclaw.model.actual"], ["outcome", "malaclaw.outcome"]] as const) {
    if (typeof event[source] === "string") attributes[target] = event[source] as string;
  }
  // MC-7.1 authorizes exporting the blocker/approval *type*, not prose. Some
  // reasons are stable codes ("quota_exhausted"); others are interpolated
  // messages or an author-supplied `disabled_reason`/`skipReason` that can
  // carry workspace detail. Export only the code-shaped ones.
  if (typeof event.reason === "string" && REASON_CODE.test(event.reason)) attributes["malaclaw.reason"] = event.reason;
  const usage = event.usage;
  if (usage && typeof usage === "object") {
    const raw = usage as Record<string, unknown>;
    for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const) if (typeof raw[key] === "number") attributes[`malaclaw.tokens.${key}`] = raw[key] as number;
  }
  return { name: `malaclaw.${event.type}`, timestamp: typeof event.ts === "string" ? event.ts : new Date().toISOString(), attributes };
}

export async function exportTelemetryEvent(event: FlowEvent, send: (url: string, body: unknown) => Promise<void> = defaultSend): Promise<void> {
  const endpoint = process.env.MALACLAW_OTEL_EXPORTER;
  if (!endpoint) return;
  const record = toTelemetryRecord(event);
  if (!record) return;
  const body = {
    resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: process.env.MALACLAW_OTEL_SERVICE_NAME ?? "malaclaw" } }] }, scopeSpans: [{ scope: { name: "malaclaw" }, spans: [{ name: record.name, startTimeUnixNano: String(Date.parse(record.timestamp) * 1_000_000), endTimeUnixNano: String(Date.parse(record.timestamp) * 1_000_000), attributes: Object.entries(record.attributes).map(([key, value]) => ({ key, value: typeof value === "number" ? { intValue: String(value) } : typeof value === "boolean" ? { boolValue: value } : { stringValue: value } })) }] }] }],
  };
  try { await send(endpoint, body); } catch { /* observability must never affect flow correctness */ }
}

async function defaultSend(url: string, body: unknown): Promise<void> {
  await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
