"""The native backend: a thin wrapper over `jobs`. It changes nothing in the native code paths."""

from __future__ import annotations

from pathlib import Path

from .. import jobs
from ..home import Home
from ..store import Store
from .base import CancelResult, Handle, Observation

_PHASES = {"reserved": "pending", "starting": "pending", "running": "running", "uncertain": "unknown"}


class NativeBackend:
    id = "native"

    def __init__(self, store: Store, home: Home):
        self.store, self.home = store, home

    def probe(self) -> dict:
        with self.store.read() as c:
            live = c.execute("SELECT COUNT(*) FROM attempts WHERE phase!='ended'").fetchone()[0]
        return {"backend": self.id, "max_workers": self.home.max_workers(), "live": live}

    def submit(self, spec: jobs.JobSpec, **kw) -> jobs.Admission:
        return jobs.submit(spec, home=self.home, **kw)

    def resume(self, run_id: str, **kw) -> jobs.Admission:
        return jobs.resume(self.store, self.home, run_id, **kw)

    def start(self, run_id: str, attempt_id: str, spec: jobs.JobSpec, stage: Path | None = None) -> Handle:
        jobs.launch(self.store, self.home, attempt_id, spec)
        return Handle(run_id, attempt_id, stage=str(self.home.attempts / attempt_id))

    def inspect(self, h: Handle) -> Observation:
        a = self.store.get_attempt(h.attempt_id)
        if a["phase"] != "ended":
            return Observation(_PHASES.get(a["phase"], "unknown"))
        ok = a["outcome"] == "completed"
        return Observation("reported_ok" if ok else "reported_failed", detail=a["outcome"] or "")

    def collect(self, h: Handle) -> Path:
        return Path(self.store.get_attempt(h.attempt_id)["workdir"]) / "out"

    def cancel(self, h: Handle) -> CancelResult:
        res = jobs.cancel(self.store, self.home, h.run_id)
        return {"cancelled": "stopped", "nothing_to_cancel": "already_ended"}.get(res, "unknown")
