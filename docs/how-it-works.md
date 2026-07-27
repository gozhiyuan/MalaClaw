# How MalaClaw works

`malaclaw.yaml` is the only project contract. It declares project metadata,
explicit stage owners (`project.attached_agents`), and a strict `workflow:` IR.
The engine validates that contract before execution, then persists unit state,
events, checkpoints, artifacts, approvals, and remote-job handles under the
project’s `.malaclaw/` directory.

Each stage selects an appropriate worker runtime: a deterministic `script`, a
Codex or Claude Code harness, a bounded API worker, or `remote-job` for an
external compute adapter. The engine, rather than the worker, controls retries,
input/output contracts, validation, cancellation, approvals, and resume.

Use `malaclaw validate` before any run and `malaclaw flow run --runtime dry-run`
to rehearse without model spend. The dashboard, started from the workspace,
shows only that local workflow’s state, reviews, artifacts, and Studio editor.

MalaClaw 2.x deliberately does not provision vendor-specific agent packs,
starter catalogs, or global runtime registries. Those legacy surfaces were
removed so all maintained workflows use the same durable contract.

## Validators

Built-in validators inspect a stage's declared outputs after its worker
finishes. They are deterministic release gates; unknown validator names fail
closed. Add external validator commands when a workflow needs a domain-specific
check with its own structured findings.

- `json_parseable`
- `jsonl_parseable`
- `non_empty_markdown`
- `required_output_exists`
