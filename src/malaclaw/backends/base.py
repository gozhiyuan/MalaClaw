"""Backend protocol: how an attempt is started, observed, collected and cancelled."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal, Protocol

from ..jobs import JobSpec

# pending | running | reported_ok | reported_failed | lost | unknown
ObservedState = Literal["pending", "running", "reported_ok", "reported_failed", "lost", "unknown"]
CancelResult = Literal["stopped", "already_ended", "unknown"]


@dataclass
class Handle:
    """What a backend persists on `attempts.backend_handle` (JSON)."""
    run_id: str
    attempt_id: str
    task_id: str | None = None
    dispatch_id: str | None = None
    known_dispatches: list[str] = field(default_factory=list)
    predecessor: str | None = None        # the previous attempt's dispatch (lineage; Orca sees a new Task)
    request_id: str | None = None         # minted once at reservation, sent as worker-start --retry-request
    stage: str | None = None
    job: dict = field(default_factory=dict)  # backend options and the acceptance contract

    def to_json(self) -> str:
        return json.dumps(asdict(self), sort_keys=True)

    @classmethod
    def from_json(cls, text: str) -> "Handle":
        return cls(**json.loads(text))


@dataclass
class Observation:
    state: ObservedState
    liveness: str | None = None
    usage_limit: bool = False
    detail: str = ""


class Backend(Protocol):
    id: str

    def probe(self) -> dict: ...

    def start(self, run_id: str, attempt_id: str, spec: JobSpec, stage: Path) -> Handle: ...

    def inspect(self, h: Handle) -> Observation: ...

    def collect(self, h: Handle) -> Path: ...

    def cancel(self, h: Handle) -> CancelResult: ...
