---
name: operate-flow
description: Operate and recover MalaClaw flows using validate, dry-run, supervise, approve, retry, reopen, cancel, and inspect commands.
---

# Operate a Flow

Inspect state and reports before changing a flow. Prefer a dry run before a
live runtime. Approvals and review responses are durable records; do not edit
state files by hand.

Use `malaclaw flow status`, `malaclaw flow supervise`, and the generated
reports to diagnose a unit. Retry/reopen the smallest failed unit only after
its missing input, validator finding, or operator decision is resolved.
