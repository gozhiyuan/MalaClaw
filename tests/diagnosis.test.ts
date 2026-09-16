import { describe, expect, it } from "vitest";
import type { FlowFailure } from "../src/lib/workflow/failures.js";
import { classifySituation, diagnose, diagnoseRun, renderDiagnosis } from "../src/lib/workflow/diagnosis.js";
import { deterministicFailureFingerprint, sameDeterministicFailure } from "../src/lib/workflow/deterministic-repeat.js";

/**
 * Failure handling has to be actionable.
 *
 * Every situation in the plan's table maps to one route, and the routes have
 * to be distinguishable: a rate limit and a missing dependency arriving at the
 * same "inspect the stage logs" is the behaviour these replace.
 */

const failure = (over: Partial<FlowFailure>): FlowFailure => ({
  version: 1,
  ts: "2026-09-16T10:00:00.000Z",
  stage: "source_evidence_extract",
  failure_class: "unknown",
  code: "validation_failed",
  message: "something went wrong",
  remediation: "look at it",
  recoverable: true,
  ...over,
});

describe("failure situation routing", () => {
  const cases: Array<[Partial<FlowFailure>, string, boolean]> = [
    [{ failure_class: "external_environment", code: "rate_limited" }, "transient_provider", false],
    [{ failure_class: "external_environment", code: "timeout" }, "transient_provider", false],
    [{ failure_class: "llm_contract", code: "validation_failed" }, "malformed_model_output", false],
    [{ failure_class: "deterministic_contract", code: "missing_required_input" }, "missing_dependency", true],
    [{ failure_class: "evidence_quality", code: "validation_failed" }, "insufficient_evidence", true],
    [{ failure_class: "operator_state", code: "cancelled" }, "human_decision_required", true],
    [{ failure_class: "unknown", code: "budget_exceeded" }, "budget_exhausted", true],
    [{ failure_class: "deterministic_contract", code: "invalid_measurement_envelope" }, "corrupt_state", true],
    [{ failure_class: "unknown", code: "something_new" }, "unknown", true],
  ];

  for (const [over, situation, blocks] of cases) {
    it(`routes ${over.failure_class}/${over.code} to ${situation}`, () => {
      const diagnosis = diagnose(failure(over));

      expect(diagnosis.situation).toBe(situation);
      expect(diagnosis.blocksContinuation).toBe(blocks);
      expect(diagnosis.nextActions.length).toBeGreaterThan(0);
    });
  }

  it("gives every situation a distinct expected behavior", () => {
    const behaviors = cases.map(([over]) => diagnose(failure(over)).expectedBehavior);
    // Nine failures collapsing onto one sentence is the defect being fixed.
    expect(new Set(behaviors).size).toBeGreaterThanOrEqual(7);
  });

  it("recognizes an insufficient-evidence stop wherever it is reported", () => {
    expect(classifySituation(failure({
      failure_class: "unknown",
      message: "insufficient_evidence: no citable source has a validated evidence packet",
    }))).toBe("insufficient_evidence");
  });

  it("refuses to suggest loosening the validator, and stays domain-neutral", () => {
    const diagnosis = diagnose(failure({ failure_class: "evidence_quality" }));

    expect(diagnosis.nextActions.join(" ")).toContain("Do not loosen the validator");
    // The kernel must not learn what the artifact is; see
    // tests/domain-neutrality.test.ts for the same rule over all of src/.
    const text = `${diagnosis.expectedBehavior} ${diagnosis.nextActions.join(" ")}`;
    expect(text).not.toMatch(/\b(citation|manuscript|chapter|scholarly)\b/i);
  });

  it("keeps provider error text out of the diagnosis", () => {
    const diagnosis = diagnose(failure({
      failure_class: "external_environment", code: "rate_limited",
      message: "POST https://api.example.test/v1/messages?key=sk-secret-value 429",
    }));

    const rendered = `${diagnosis.summary}\n${renderDiagnosis(diagnosis)}`;
    expect(rendered).not.toContain("sk-secret-value");
    expect(rendered).not.toContain("api.example.test");
    // It still says which stage and what kind of problem.
    expect(rendered).toContain("source_evidence_extract");
    expect(rendered).toContain("rate_limited");
  });

  it("names the artifact and failed contract when the caller knows them", () => {
    const rendered = renderDiagnosis(diagnose(
      failure({ failure_class: "llm_contract" }),
      { artifact: "evidence/source-packets.json", contract: "schemas/source-packets.schema.json" },
    ));

    expect(rendered).toContain("evidence/source-packets.json");
    expect(rendered).toContain("schemas/source-packets.schema.json");
  });

  it("collapses one repeated cause and puts blocking items first", () => {
    const diagnoses = diagnoseRun([
      failure({ failure_class: "external_environment", code: "rate_limited", attempt: 1 }),
      failure({ failure_class: "external_environment", code: "rate_limited", attempt: 2 }),
      failure({ failure_class: "external_environment", code: "rate_limited", attempt: 3 }),
      failure({ stage: "outline", failure_class: "deterministic_contract", code: "missing_required_input" }),
    ]);

    expect(diagnoses).toHaveLength(2);
    expect(diagnoses[0]?.situation).toBe("missing_dependency");
    expect(diagnoses[0]?.blocksContinuation).toBe(true);
  });
});

describe("repeated deterministic failure", () => {
  const items = [{ code: "missing_producer", severity: "error" }];

  it("fingerprints only a deterministic failure with a known input digest", () => {
    expect(deterministicFailureFingerprint("deterministic_contract", "abc", items)).toEqual({
      readDigest: "abc", codes: ["missing_producer"],
    });
    // An LLM contract failure keeps its full retry budget: the next attempt
    // genuinely might produce something different.
    expect(deterministicFailureFingerprint("llm_contract", "abc", items)).toBeUndefined();
    // Without a digest we cannot claim the inputs were unchanged.
    expect(deterministicFailureFingerprint("deterministic_contract", undefined, items)).toBeUndefined();
    // Warnings alone are not a failure to fingerprint.
    expect(deterministicFailureFingerprint("deterministic_contract", "abc", [{ code: "x", severity: "warning" }])).toBeUndefined();
  });

  it("matches only when both the inputs and the findings are identical", () => {
    const first = deterministicFailureFingerprint("deterministic_contract", "abc", items)!;

    expect(sameDeterministicFailure(undefined, first)).toBe(false);
    expect(sameDeterministicFailure(first, first)).toBe(true);
    // Inputs moved: the stage deserves another attempt.
    expect(sameDeterministicFailure(first, { readDigest: "def", codes: ["missing_producer"] })).toBe(false);
    // Same inputs, different failure: something did change, so allow it.
    expect(sameDeterministicFailure(first, { readDigest: "abc", codes: ["other_code"] })).toBe(false);
  });

  it("is order-insensitive across finding codes", () => {
    const a = deterministicFailureFingerprint("deterministic_contract", "abc", [
      { code: "b", severity: "error" }, { code: "a", severity: "error" },
    ])!;
    const b = deterministicFailureFingerprint("deterministic_contract", "abc", [
      { code: "a", severity: "error" }, { code: "b", severity: "error" }, { code: "a", severity: "error" },
    ])!;

    expect(sameDeterministicFailure(a, b)).toBe(true);
  });
});
