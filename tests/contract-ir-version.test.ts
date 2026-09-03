import { describe, it, expect } from "vitest";
import { assertSupportedIrVersion, IrVersionError, SUPPORTED_IR_VERSION } from "../src/lib/workflow/validate.js";

describe("IR version enforcement", () => {
  it("accepts a v2 manifest", () => {
    expect(() => assertSupportedIrVersion({ ir_version: 2, stages: [] })).not.toThrow();
    expect(SUPPORTED_IR_VERSION).toBe(2);
  });

  it("rejects an unversioned manifest as v1 with a migration message", () => {
    try {
      assertSupportedIrVersion({ stages: [] });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(IrVersionError);
      expect((error as Error).message).toMatch(/ir_version 1 is no longer supported/);
      expect((error as Error).message).toMatch(/recompile/i);
    }
  });

  it("rejects an explicit v1 manifest", () => {
    expect(() => assertSupportedIrVersion({ ir_version: 1, stages: [] })).toThrow(IrVersionError);
  });

  it("rejects a future version rather than guessing", () => {
    expect(() => assertSupportedIrVersion({ ir_version: 3, stages: [] })).toThrow(IrVersionError);
  });

  it("rejects a non-numeric version", () => {
    expect(() => assertSupportedIrVersion({ ir_version: "2", stages: [] })).toThrow(IrVersionError);
  });
});
