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

describe("symlinked envelopes", () => {
  it("refuses an in-workspace name whose target is outside", async () => {
    const fsp = await import("node:fs/promises");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "malaclaw-link-"));
    const outside = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "malaclaw-out-"));
    try {
      await fsp.writeFile(nodePath.join(outside, "secret.json"), "{}", "utf-8");
      await fsp.symlink(nodePath.join(outside, "secret.json"), nodePath.join(root, "envelope.json"));
      // A lexical check passes this: the NAME is inside the root. What gets
      // read is the target.
      expect(() => resolveInside(root, "envelope.json", "envelope")).toThrow(/outside|link/);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it("accepts a link that stays inside the root", async () => {
    const fsp = await import("node:fs/promises");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const root = await fsp.mkdtemp(nodePath.join(os.tmpdir(), "malaclaw-link2-"));
    try {
      await fsp.mkdir(nodePath.join(root, "reports"), { recursive: true });
      await fsp.writeFile(nodePath.join(root, "reports", "real.json"), "{}", "utf-8");
      await fsp.symlink(nodePath.join(root, "reports", "real.json"), nodePath.join(root, "envelope.json"));
      expect(() => resolveInside(root, "envelope.json", "envelope")).not.toThrow();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
