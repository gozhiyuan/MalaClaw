import os
from pathlib import Path

import pytest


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
