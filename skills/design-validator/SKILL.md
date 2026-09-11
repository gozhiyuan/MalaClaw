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

Keep validators side-effect free except for declared repair reports. Exercise
valid, malformed, missing-artifact, stale-observation, and unmeasurable cases
before attaching a validator to a paid workflow.
