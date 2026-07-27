# Repository workflow

MalaClaw 2.x is a durable workflow engine. A project supplies `malaclaw.yaml`,
declares its workflow owners in `project.attached_agents`, and chooses worker
runtimes per stage or when running the flow. It does not install agent packs,
starter catalogs, or vendor-specific workspaces.

```bash
malaclaw validate
malaclaw flow run --runtime dry-run
malaclaw flow status
malaclaw flow approve <approval-id>
malaclaw flow run --runtime codex
```

Use `examples/workflows/` as the starting point for a new repository. Each
example is a testable contract with declared artifacts, validators, approvals,
and a no-cost dry-run path. Use `malaclaw dashboard` from the project directory
to inspect that one workspace’s runs, reviews, artifacts, and workflow Studio.
