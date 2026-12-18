import os
from pathlib import Path

import pytest

FORBID = ("MALACLAW_FORBID_REAL_CLAUDE", "MALACLAW_FORBID_REAL_ORCA")


def pytest_configure(config):
    """Set the real-binary guards in the process environment, where no monkeypatch undo can remove them."""
    for name in FORBID:
        os.environ[name] = "1"


@pytest.fixture
def home(tmp_path, monkeypatch):
    root = tmp_path / "mc home"
    monkeypatch.setenv("MALACLAW_HOME", str(root))
    from malaclaw.home import get_home

    return get_home().ensure()


@pytest.fixture
def store(home):
    from malaclaw.store import Store

    return Store(home)


FAKES = Path(__file__).parent / "fakes"


@pytest.fixture(autouse=True)
def _fakes_on_pythonpath(monkeypatch):
    monkeypatch.setenv("PYTHONPATH", str(FAKES) + os.pathsep + os.environ.get("PYTHONPATH", ""))


@pytest.fixture(autouse=True)
def _never_real_claude(monkeypatch):
    """No offline test may reach the real Claude CLI, even through a default executable name."""
    monkeypatch.setenv("MALACLAW_FORBID_REAL_CLAUDE", "1")


@pytest.fixture(autouse=True)
def _never_real_orca(monkeypatch):
    """No offline test may reach a real `orca` binary: only the marked fake is accepted."""
    monkeypatch.setenv("MALACLAW_FORBID_REAL_ORCA", "1")


from fakes import originals  # noqa: E402,F401  (captures the real watcher launcher before it is patched)


@pytest.fixture(autouse=True)
def _never_real_sweep(monkeypatch):
    """No offline test may scan the real process table or start a real watcher: tests that exercise the Orca path
    patch in a mocked scanner (tests/fakes/fake_scan.py)."""
    from malaclaw import sweep

    def refuse(*a, **kw):
        raise RuntimeError("tests must use a mocked scanner and must not start a watcher")

    monkeypatch.setattr(sweep, "default_scanner", refuse)
    monkeypatch.setattr(sweep, "spawn_watcher", refuse)
    from malaclaw.backends import orca

    monkeypatch.setattr(orca, "STOP_GRACE", 0.0)  # mocked processes never exit by themselves


def _wrapper(bin_dir: Path, name: str, target: Path) -> None:
    import sys

    path = bin_dir / name
    path.write_text(f"#!/bin/sh\n# MALACLAW-FAKE-ORCA wrapper\nexec '{sys.executable}' '{target}' \"$@\"\n")
    path.chmod(0o755)


@pytest.fixture
def fake_bin(tmp_path, monkeypatch):
    """A bin directory first on PATH with fake `orca` and `mrmaliang` executables."""
    bin_dir = tmp_path / "fake bin"
    bin_dir.mkdir()
    _wrapper(bin_dir, "orca", FAKES / "fake_orca.py")
    _wrapper(bin_dir, "mrmaliang", FAKES / "fake_mrmaliang.py")
    monkeypatch.setenv("PATH", str(bin_dir) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("MALACLAW_ORCA", str(bin_dir / "orca"))  # the fake by absolute path, not by PATH order
    monkeypatch.setenv("FAKE_ORCA_STATE", str(tmp_path / "orca-state.json"))
    monkeypatch.setenv("FAKE_ORCA_LOG", str(tmp_path / "orca-calls.jsonl"))
    monkeypatch.setenv("FAKE_MRMALIANG_LOG", str(tmp_path / "mrmaliang-calls.jsonl"))
    return bin_dir
