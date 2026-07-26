---
name: design-validator
description: Build deterministic MalaClaw artifact validators and structured findings; use when an agent output must be checked before downstream work proceeds.
---

# Design a Validator

Validate schema, paths, provenance, and artifacts deterministically. Return
structured findings with a stable code, severity, affected artifact, and
actionable remediation. Never treat an LLM assertion as verification.

Keep validators side-effect free except for declared repair reports. Exercise
valid, malformed, missing-artifact, and stale-state cases before attaching a
validator to a paid workflow.
