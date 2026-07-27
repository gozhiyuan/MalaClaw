# Harness-native crew

This example shows how to use a harness's own subagent/delegation capability
without giving up MalaClaw's durable control boundary. The researcher, critic,
and synthesizer are bounded roles inside **one** persisted `research_team`
unit; they are not a second scheduler or a dynamically expanding workflow.

The bundled [`research-team`](./skills/research-team/SKILL.md) skill is loaded
into the worker prompt. It grants no tools: the stage's `allowed_tools` list,
runtime capabilities, artifact schema, and the engine's retry/approval policy
remain authoritative.

```bash
malaclaw validate

# Run only after authenticating the selected harness and reviewing the contract.
malaclaw flow run --runtime codex
# or: malaclaw flow run --reset --runtime claude-code
```

The generic dry-run runtime produces placeholder JSON, which intentionally does
not satisfy this evidence schema. For live work, supply a concrete research
question in the workspace and extend the output schema/declared inputs to match
the evidence you require.
