import { afterEach, describe, expect, it } from "vitest";
import { exportTelemetryEvent, toTelemetryRecord } from "../src/lib/workflow/telemetry-export.js";

const saved = process.env.MALACLAW_OTEL_EXPORTER;
afterEach(() => { if (saved === undefined) delete process.env.MALACLAW_OTEL_EXPORTER; else process.env.MALACLAW_OTEL_EXPORTER = saved; });

describe("optional telemetry export", () => {
  it("exports only allowlisted operational metadata", () => {
    const record = toTelemetryRecord({ type: "unit_succeeded", key: "draft", requestedRuntime: "codex", actualRuntime: "codex", usage: { inputTokens: 12 }, prompt: "secret", artifacts: ["body"] });
    expect(record).toMatchObject({ name: "malaclaw.unit_succeeded", attributes: { "malaclaw.unit_key": "draft", "malaclaw.runtime.actual": "codex", "malaclaw.tokens.inputTokens": 12 } });
    expect(JSON.stringify(record)).not.toContain("secret");
    expect(toTelemetryRecord({ type: "unrelated", prompt: "secret" })).toBeNull();
  });

  it("exports a stable reason code but not free-form reason prose", () => {
    const code = toTelemetryRecord({ type: "flow_paused_blocker", key: "draft", reason: "quota_exhausted" });
    expect(code?.attributes["malaclaw.reason"]).toBe("quota_exhausted");

    // Interpolated run-limit messages and author-supplied skip reasons can
    // carry workspace detail, so they must not reach a collector.
    for (const reason of [
      "recorded tokens 1,200,000 reached max_recorded_tokens 1,000,000",
      "skipped because /Users/alice/private-study lacks approval",
    ]) {
      const record = toTelemetryRecord({ type: "unit_skipped", key: "draft", reason });
      expect(record?.attributes["malaclaw.reason"]).toBeUndefined();
      expect(JSON.stringify(record)).not.toContain("private-study");
    }
  });

  it("does nothing when disabled and isolates exporter failures", async () => {
    delete process.env.MALACLAW_OTEL_EXPORTER;
    await expect(exportTelemetryEvent({ type: "unit_succeeded", key: "a" }, async () => { throw new Error("must not run"); })).resolves.toBeUndefined();
    process.env.MALACLAW_OTEL_EXPORTER = "http://collector.invalid/v1/traces";
    await expect(exportTelemetryEvent({ type: "unit_succeeded", key: "a" }, async () => { throw new Error("offline"); })).resolves.toBeUndefined();
  });
});
