---
name: operate-flow
description: Operate and recover MalaClaw flows using validate, dry-run, supervise, approve, retry, reopen, cancel, and inspect commands.
---

# Operate a Flow

Inspect state and reports before changing a flow. Prefer a dry run before a
live runtime. Approvals and review responses are durable records; do not edit
state files by hand.

Start with `malaclaw flow diagnose` and the operator brief. Classify before
retrying: transient provider failures can recover within the existing attempt
budget; malformed artifacts need targeted repair; deterministic contract
defects need a code/configuration correction; insufficient evidence needs a
bounded new strategy or an operator scope decision; pending approvals need a
human response. A budget pause is not permission to raise a ceiling.

Use `malaclaw flow status`, `malaclaw flow supervise`, and the generated
reports to diagnose a unit. Retry/reopen the smallest failed unit only after
its missing input, validator finding, or operator decision is resolved.

Blocks are durable contract states, not ordinary failed units. Start with
`malaclaw flow blocks`. For a repairable block, run exactly its declared
`malaclaw flow repair-block <id> --capability <name>` action; it must produce
a fresh measurement for the blocked criteria. If an evaluator was deliberately
rebased, review it and add `--accept-rebased-evaluator`. Use
`malaclaw flow resolve-block <id> --resolution "…" --force` only when no
declared capability can clear the block, and preserve that operator decision.
Do not repeat an unchanged deterministic failure or claim a stopped run has
completed. Prefer a changed effect from the declared catalog; if strategies
are exhausted or prerequisites unavailable, report the concrete decision needed.
