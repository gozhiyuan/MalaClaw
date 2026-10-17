"""Deterministic command adapter, for tests and non-model jobs."""

from __future__ import annotations

from pathlib import Path

from .base import UsageReport, canonical_sha


class ScriptAdapter:
    id = "script"
    requires_qualification = False

    def __init__(self, argv: list[str]):
        if not argv:
            raise ValueError("script adapter needs argv")
        self.argv = list(argv)

    def config_sha(self) -> str:
        return canonical_sha({"adapter": self.id, "argv": self.argv})

    def build_command(self, workdir: Path, prompt: str, model: str | None) -> list[str]:
        return [*self.argv, prompt]

    def parse_events(self, events_path: Path) -> UsageReport:
        return UsageReport(known=True)

    def classify_failure(self, report: UsageReport, stderr: str, returncode: int) -> tuple[str, str]:
        return ("failed", "worker_error")
