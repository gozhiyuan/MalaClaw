---
name: design-validator
description: Build deterministic MalaClaw artifact validators and structured findings; use when an agent output must be checked before downstream work proceeds.
---

# Design a Validator

Validate schema, paths, provenance, and artifacts deterministically. Return
structured findings with a stable code, severity, affected artifact, effect,
and actionable remediation. Bind each acceptance metric to its registry-owned
finding kind and permitted effect; never let runtime JSON invent a new pairing.
If a check fails without an observed, routable defect, set
`requires_diagnosis` rather than guessing an owner. Never treat an LLM
assertion as verification.

Prefer side-effect-free validators. Any normalization, backup or repair is a
real write and belongs in the operation's effect contract. Distinguish a
deterministic integrity defect from a configured acceptance failure and an
advisory heuristic. Record model judgment and uncertainty separately from
deterministic provenance; a located excerpt does not prove entailment.

Exercise
valid, malformed, missing-artifact, stale-observation, and unmeasurable cases
inside task isolation and through commit before attaching a validator to a
paid workflow. A validator that succeeds in a populated canonical workspace
may still depend on undeclared inputs or write an undeclared backup.
