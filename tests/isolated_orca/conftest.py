"""Opt-in proofs against an isolated `orca serve` runtime (see runtime.py). Skipped unless
MALACLAW_ISOLATED_ORCA names a runtime directory made by `runtime.py up`; never run in CI."""
import json
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import runtime  # noqa: E402

ENV = "MALACLAW_ISOLATED_ORCA"


def pytest_collection_modifyitems(config, items):
    here = Path(__file__).parent
    for item in items:
        if here in Path(str(item.fspath)).parents:
            item.add_marker(pytest.mark.isolated_orca)
            if not os.environ.get(ENV):
                item.add_marker(pytest.mark.skip(reason=f"set {ENV} to an isolated runtime made by runtime.py up"))


@pytest.fixture(scope="session")
def iso_root():
    root = Path(os.environ[ENV]).resolve()
    runtime.verify(root)  # refuses unless the runtime, agent setting and coordinator shell are all isolated
    return root


@pytest.fixture(scope="session")
def evidence(iso_root):
    d = Path(os.environ.get("MALACLAW_ISOLATED_ORCA_EVIDENCE", iso_root / "evidence"))
    d.mkdir(parents=True, exist_ok=True)

    def record(name: str, data) -> None:
        (d / f"{name}.json").write_text(json.dumps(data, indent=1, default=str))
    return record


@pytest.fixture
def proof(iso_root, tmp_path, evidence):
    from proofs import Proof

    p = Proof(iso_root, tmp_path, evidence)
    yield p
    p.cleanup()


def wait_until(fn, timeout: float, every: float = 0.5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(every)
    return fn()
