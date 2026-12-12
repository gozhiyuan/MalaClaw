"""The native backend is a thin wrapper over `jobs`; native attempts keep backend NULL."""

from malaclaw.backends.base import Handle
from malaclaw.backends.native import NativeBackend
from test_supervise import spec


def test_native_backend_wraps_jobs(home, store):
    backend = NativeBackend(store, home)
    assert backend.probe()["backend"] == "native"
    adm = backend.submit(spec(), wait=True, timeout=60)
    h = Handle(adm.run_id, adm.attempt_id)
    assert backend.inspect(h).state == "reported_ok"
    assert (backend.collect(h) / "result.txt").read_text().startswith("ok")
    assert backend.cancel(h) == "already_ended"
    assert store.get_attempt(adm.attempt_id)["backend"] is None


def test_native_backend_reports_failure(home, store, monkeypatch):
    monkeypatch.setenv("FAKE_CONTENT", "bad")
    backend = NativeBackend(store, home)
    adm = backend.submit(spec(), wait=True, timeout=60)
    obs = backend.inspect(Handle(adm.run_id, adm.attempt_id))
    assert (obs.state, obs.detail) == ("reported_failed", "invalid_output")
