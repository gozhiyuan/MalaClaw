# Reviewed change pipeline

This example is for a bounded code or configuration change where planning and
verification must be durable. It demonstrates the division of responsibility:

```text
CHANGE_REQUEST.md
  -> model-written implementation plan
  -> human approval
  -> model-written implementation summary
  -> deterministic script verifier
```

The implementation stage may use Codex or Claude Code. The verifier is pinned
to `script`, so the workflow records a deterministic verdict rather than asking
a model to assert that its own work is correct.

## Run it

Replace the included `CHANGE_REQUEST.md` with the requested scope, constraints,
and checks. The included verifier proves the protocol by requiring a nonempty
implementation summary; replace it with project-specific tests before relying
on this template for a release.

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow report
malaclaw flow approve <approval-id>
malaclaw flow continue --runtime dry-run

# After reviewing the plan, re-run from a clean state with a live harness.
malaclaw flow run --reset --runtime claude-code
# or: malaclaw flow run --reset --runtime codex
```

The final `script` stage still executes during a live run. It must stay
side-effect-free unless its command and permissions are deliberately expanded.
