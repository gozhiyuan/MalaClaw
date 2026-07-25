import { describe, it, expect, beforeEach } from "vitest";
import { createDashboardEvent, resetEventCursor } from "../../server/events/types.js";
import { EventCursor, parseDashboardEvent } from "../lib/events.js";

/**
 * Client half of the UI-0.4 event-schema tests. Kept out of server/__tests__
 * because tsconfig.server.json enforces a rootDir of `server/` — the server
 * build must not pull in SPA code.
 */
beforeEach(() => resetEventCursor());

describe("client event parsing", () => {
  it("parses a versioned envelope", () => {
    const raw = JSON.stringify(createDashboardEvent("projects:changed", { projectDir: "/tmp/x" }));
    expect(parseDashboardEvent(raw)).toMatchObject({
      version: 1, id: 1, type: "projects:changed", payload: { projectDir: "/tmp/x" },
    });
  });

  it("normalizes a legacy unversioned event instead of dropping it", () => {
    // A tab left open across a server upgrade must keep working.
    const parsed = parseDashboardEvent(JSON.stringify({ type: "skills:changed", projectId: "p1" }));
    expect(parsed).toMatchObject({ version: 1, type: "skills:changed", projectId: "p1", id: 0 });
    expect(parsed!.payload).toEqual({ projectId: "p1" });
  });

  it("returns null for malformed input", () => {
    expect(parseDashboardEvent("not json")).toBeNull();
    expect(parseDashboardEvent(JSON.stringify({ nope: true }))).toBeNull();
  });
});

describe("EventCursor", () => {
  it("advances on each event", () => {
    const cursor = new EventCursor();
    expect(cursor.value).toBe(0);
    cursor.observe(createDashboardEvent("a"));
    cursor.observe(createDashboardEvent("b"));
    expect(cursor.value).toBe(2);
  });

  it("detects a skipped id", () => {
    const cursor = new EventCursor();
    cursor.observe(createDashboardEvent("a")); // id 1
    createDashboardEvent("dropped");           // id 2 never delivered
    const { gap } = cursor.observe(createDashboardEvent("c")); // id 3
    expect(gap).toBe(true);
    expect(cursor.value).toBe(3);
  });

  it("does not report a gap for the first event seen", () => {
    const cursor = new EventCursor();
    createDashboardEvent("a");
    createDashboardEvent("b");
    expect(cursor.observe(createDashboardEvent("c")).gap).toBe(false);
  });

  it("ignores legacy events with no usable position", () => {
    const cursor = new EventCursor();
    cursor.observe(createDashboardEvent("a"));
    const legacy = parseDashboardEvent(JSON.stringify({ type: "legacy" }))!;
    expect(cursor.observe(legacy).gap).toBe(false);
    expect(cursor.value).toBe(1);
  });

  it("never moves backwards on out-of-order delivery", () => {
    const cursor = new EventCursor();
    const a = createDashboardEvent("a");
    const b = createDashboardEvent("b");
    cursor.observe(b);
    cursor.observe(a);
    expect(cursor.value).toBe(2);
  });
});
