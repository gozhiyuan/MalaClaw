import { describe, it, expect } from "vitest";
import path from "node:path";
import { resolveInside } from "../src/lib/workflow/safe-envelope.js";

describe("envelope path containment", () => {
  it("resolves an ordinary declared path inside the root", () => {
    expect(resolveInside("/tmp/ws", "reports/m.json", "envelope"))
      .toBe(path.resolve("/tmp/ws/reports/m.json"));
  });

  it("refuses a path that climbs out of the root", () => {
    // Ingestion writes what it reads into the observation store as trusted
    // measurements, so reading an arbitrary file is not a small leak.
    for (const escape of ["../outside.json", "../../etc/passwd", "reports/../../x.json"]) {
      expect(() => resolveInside("/tmp/ws", escape, "envelope"), escape).toThrow(/escapes/);
    }
  });

  it("refuses an absolute path outside the root", () => {
    expect(() => resolveInside("/tmp/ws", "/etc/passwd", "envelope")).toThrow(/escapes/);
  });

  it("accepts an absolute path that is already inside the root", () => {
    expect(resolveInside("/tmp/ws", "/tmp/ws/reports/m.json", "envelope"))
      .toBe(path.resolve("/tmp/ws/reports/m.json"));
  });
});
