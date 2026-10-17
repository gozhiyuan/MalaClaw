"""Adapter protocol: how a worker is invoked and how its usage is read back."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


@dataclass
class UsageReport:
    known: bool
    invocations: int = 1
    turns: int | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    session_id: str | None = None
    is_error: bool = False
    error_text: str = ""

    def as_usage_rows(self) -> list[tuple[str, int, bool]]:
        # An invocation is something the host did, so it is always known.
        rows = [("invocations", self.invocations, True)]
        if self.turns is not None:
            rows.append(("turns", self.turns, self.known))
        for kind in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"):
            rows.append((kind, getattr(self, kind), self.known))
        return rows


class Adapter(Protocol):
    id: str
    requires_qualification: bool

    def config_sha(self) -> str: ...

    def build_command(self, workdir: Path, prompt: str, model: str | None) -> list[str]: ...

    def parse_events(self, events_path: Path) -> UsageReport: ...

    def classify_failure(self, report: UsageReport, stderr: str, returncode: int) -> tuple[str, str]: ...


def canonical_sha(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
