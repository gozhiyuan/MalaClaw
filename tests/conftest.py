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
