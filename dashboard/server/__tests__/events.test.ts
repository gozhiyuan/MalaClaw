import { describe, it, expect, beforeEach } from "vitest";
import {
  createDashboardEvent,
  DASHBOARD_EVENT_VERSION,
  EventLog,
  isDashboardEvent,
  resetEventCursor,
} from "../events/types.js";

beforeEach(() => resetEventCursor());

describe("dashboard event envelope", () => {
  it("stamps version, monotonic id, timestamp and payload", () => {
    const first = createDashboardEvent("projects:changed", { projectDir: "/tmp/x" });
    const second = createDashboardEvent("skills:changed");

    expect(first).toMatchObject({
      version: DASHBOARD_EVENT_VERSION,
      id: 1,
      type: "projects:changed",
      payload: { projectDir: "/tmp/x" },
    });
    expect(second.id).toBe(2);
    expect(Date.parse(first.timestamp)).not.toBeNaN();
  });

  it("mirrors payload fields at the top level for existing clients", () => {
    // The current SPA reads event.projectId / event.teamId directly. Breaking
    // that would silently stop cache invalidation rather than fail loudly.
    const event = createDashboardEvent("memory:changed", { projectId: "p1", teamId: "t1" });
    expect(event.projectId).toBe("p1");
    expect(event.teamId).toBe("t1");
    expect(event.payload).toEqual({ projectId: "p1", teamId: "t1" });
  });

  it("never lets a payload field shadow an envelope field", () => {
    const event = createDashboardEvent("weird", { version: 99, id: 12345, type: "spoofed" } as Record<string, unknown>);
    expect(event.version).toBe(DASHBOARD_EVENT_VERSION);
    expect(event.id).toBe(1);
    expect(event.type).toBe("weird");
    // The original values remain visible in the payload.
    expect(event.payload).toMatchObject({ version: 99, type: "spoofed" });
  });

  it("promotes declared meta ids and omits undefined ones", () => {
    const event = createDashboardEvent("unit:changed", {}, { runId: "r1", unitId: "plan" });
    expect(event).toMatchObject({ runId: "r1", unitId: "plan" });
    expect(Object.hasOwn(event, "projectId")).toBe(false);
  });

  it("recognizes its own envelopes and rejects other objects", () => {
    expect(isDashboardEvent(createDashboardEvent("x"))).toBe(true);
    expect(isDashboardEvent({ type: "x" })).toBe(false);
    expect(isDashboardEvent(null)).toBe(false);
    expect(isDashboardEvent({ version: 2, id: 1, timestamp: "", type: "x", payload: {} })).toBe(false);
  });
});

describe("EventLog replay buffer", () => {
  it("returns only events newer than the cursor", () => {
    const log = new EventLog();
    for (const type of ["a", "b", "c"]) log.append(createDashboardEvent(type));

    expect(log.since(0).map((e) => e.type)).toEqual(["a", "b", "c"]);
    expect(log.since(1).map((e) => e.type)).toEqual(["b", "c"]);
    expect(log.since(3)).toEqual([]);
    expect(log.latestId).toBe(3);
  });

  it("returns the whole buffer when no cursor is supplied", () => {
    const log = new EventLog();
    log.append(createDashboardEvent("a"));
    expect(log.since()).toHaveLength(1);
  });

  it("drops the oldest events past capacity", () => {
    const log = new EventLog(3);
    for (const type of ["a", "b", "c", "d", "e"]) log.append(createDashboardEvent(type));
    expect(log.size).toBe(3);
    expect(log.since(0).map((e) => e.type)).toEqual(["c", "d", "e"]);
  });

  it("reports a gap when the client's cursor predates the retained window", () => {
    // The decisive case: the client was away long enough that its missing
    // events have been evicted, so an incremental replay would silently omit
    // them and the client must re-fetch a snapshot instead.
    const log = new EventLog(2);
    for (const type of ["a", "b", "c", "d"]) log.append(createDashboardEvent(type));
    expect(log.hasGap(1)).toBe(true);
    expect(log.hasGap(3)).toBe(false);
    // A brand-new client (cursor 0) is not a gap; it just needs a snapshot.
    expect(log.hasGap(0)).toBe(false);
  });

  it("reports no gap on an empty buffer", () => {
    expect(new EventLog().hasGap(5)).toBe(false);
  });
});
