---
name: malaclaw-getting-started
description: Choose between a native agent task, a simple MalaClaw workflow, and a domain compiler; use when starting or scoping a durable agent workflow.
---

# MalaClaw Getting Started

Use a native agent for exploratory, restartable work with human review. Use a
MalaClaw workflow when artifacts, approvals, retries, limits, or resumption
must be durable. Use a domain compiler when a product owns scientific,
evidence, or compliance semantics above the execution engine.

Start with `malaclaw validate`, then `malaclaw flow run --runtime dry-run`.
Do not grant shell/network permissions or start a paid runtime implicitly.
