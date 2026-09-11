"""Minimal Python authoring helpers that emit canonical MalaClaw YAML."""
from __future__ import annotations

from typing import Any, Mapping, Sequence

import yaml

from .models import validate_manifest


def stage(id: str, owner: str, **fields: Any) -> dict[str, Any]:
    return {"id": id, "owner": owner, **{key: value for key, value in fields.items() if value is not None}}


def manifest(project_id: str, stages: Sequence[Mapping[str, Any]], *, attached_agents: Sequence[str] | None = None, **workflow: Any) -> dict[str, Any]:
    value = {
        "version": 1,
        "project": {"id": project_id, **({"attached_agents": list(attached_agents)} if attached_agents else {})},
        # The kernel refuses a manifest that does not say which IR it was
        # written against: an unversioned one used to be read as v1, and under
        # v2 that silence would let a workflow with no effect declarations run
        # as though it had declared none deliberately. An explicit caller may
        # still override it, which is how a migration test writes a v1.
        "workflow": {"ir_version": 2, "stages": [dict(item) for item in stages], **workflow},
    }
    return validate_manifest(value)


def emit_yaml(value: Mapping[str, Any]) -> str:
    validate_manifest(value)
    return yaml.safe_dump(dict(value), sort_keys=False, allow_unicode=True)
