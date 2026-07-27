# Getting started

Install from a source checkout, build, and validate an example:

```bash
npm install && npm run build
cp -R examples/workflows/repository-survey /tmp/repository-survey
cd /tmp/repository-survey
malaclaw validate
malaclaw flow run --runtime dry-run
```

Replace `dry-run` with `codex` or `claude-code` only after reviewing the
workflow, its declared tools, outputs, validators, and approval gates. A
manifest has no global runtime or pack setting; declare workflow owners under
`project.attached_agents` and select runtimes per stage or at `flow run`.

Run `malaclaw dashboard` in the project directory for the local operator
cockpit. See [workflow-runtime.md](./workflow-runtime.md) for runtime setup.
