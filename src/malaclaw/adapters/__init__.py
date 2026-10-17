"""Adapter registry."""

from __future__ import annotations

from .base import Adapter, UsageReport


def get_adapter(name: str, options: dict) -> Adapter:
    if name == "script":
        from .script import ScriptAdapter

        return ScriptAdapter(options.get("argv", []))
    if name == "claude_code":
        from .claude_code import ClaudeCodeAdapter

        return ClaudeCodeAdapter(executable=options.get("executable", "claude"), model=options.get("model"))
    raise KeyError(f"unknown adapter: {name}")


__all__ = ["Adapter", "UsageReport", "get_adapter"]
