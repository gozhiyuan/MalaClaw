import type { FailureClass } from "./failures.js";

/**
 * Recognising a deterministic failure the run has already produced.
 *
 * `EXECUTION_POLICY` sends a failed unit to `retry_unit`, which is right for a
 * worker that might do better next time. It is wrong for a script whose
 * inputs have not moved: that stage is a function, and running it again over
 * the same bytes returns the same error. The cost is not only time — three
 * identical failures in the ledger make the one real cause harder to see.
 *
 * Deliberately narrow. Only a `deterministic_contract` failure with a known
 * read digest qualifies; an LLM contract failure, an environment failure, or
 * a unit whose inputs could not be digested all keep their full retry budget.
 */

export type DeterministicFingerprint = {
  readDigest: string;
  codes: string[];
};

export function deterministicFailureFingerprint(
  failureClass: FailureClass,
  readDigest: string | undefined,
  items: Array<{ code: string; severity: string }>,
): DeterministicFingerprint | undefined {
  if (failureClass !== "deterministic_contract") return undefined;
  // Without a digest we cannot claim the inputs were unchanged, and guessing
  // would suppress a retry that might legitimately have succeeded.
  if (!readDigest) return undefined;
  const codes = [...new Set(items.filter((item) => item.severity === "error").map((item) => item.code))].sort();
  if (codes.length === 0) return undefined;
  return { readDigest, codes };
}

export function sameDeterministicFailure(
  previous: DeterministicFingerprint | undefined,
  current: DeterministicFingerprint,
): boolean {
  if (!previous) return false;
  return previous.readDigest === current.readDigest
    && previous.codes.length === current.codes.length
    && previous.codes.every((code, index) => code === current.codes[index]);
}
