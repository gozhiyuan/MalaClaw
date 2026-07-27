# Reviewed repository survey

This is the smallest useful Claude Code/Codex research-flow template. It maps
the current workspace into three durable artifacts:

```text
workspace
  -> reports/repository-map.md
  -> reports/repository-findings.md
  -> human approval
  -> reports/repository-survey.md
```

The workflow intentionally leaves its worker unpinned. It is dry-runnable in
CI, then the operator chooses `codex` or `claude-code` for the live pass.
`allowed_tools` is an explicit harness grant, not a promise that every runtime
has those tools.

## Run it

To try the template by itself, copy this directory to a disposable location. To
survey a real repository, copy only `malaclaw.yaml` into that repository (or
merge its workflow block into the repository's own manifest). Add
repository-specific files to `external_inputs` only when you need the engine to
require and record them before a run.

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow report
malaclaw flow review --batch          # only for this tutorial dry run

# Restart from a clean state for the paid/live pass.
malaclaw flow run --reset --runtime codex
# or: malaclaw flow run --reset --runtime claude-code
```

For a real run, inspect the findings and approve the individual approval ID
shown by `malaclaw flow report`; do not use batch approval by default.
