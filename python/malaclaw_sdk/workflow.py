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
        "workflow": {"stages": [dict(item) for item in stages], **workflow},
    }
    return validate_manifest(value)


def emit_yaml(value: Mapping[str, Any]) -> str:
    validate_manifest(value)
    return yaml.safe_dump(dict(value), sort_keys=False, allow_unicode=True)
