"""Opt-in proofs against an isolated `orca serve` runtime (see runtime.py). Skipped unless
MALACLAW_ISOLATED_ORCA names a runtime directory made by `runtime.py up`. Under CI (`CI` set) they are always
skipped, and asking for them there is an error, before any Orca call."""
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
    mine = [item for item in items if here in Path(str(item.fspath)).parents]
    ci = runtime.gate()
    if ci and mine and os.environ.get(ENV):
        raise pytest.UsageError(f"{ENV} is set but {ci}")
    for item in mine:
        item.add_marker(pytest.mark.isolated_orca)
        if ci:
            item.add_marker(pytest.mark.skip(reason=ci))
        elif not os.environ.get(ENV):
            item.add_marker(pytest.mark.skip(reason=f"set {ENV} to an isolated runtime made by runtime.py up"))


@pytest.fixture(scope="session")
def iso_root():
    if runtime.gate():
        pytest.fail(runtime.gate())
    root = Path(os.path.realpath(os.environ[ENV]))
    runtime.verify(root)  # ownership record, fakes, PATH, runtime, setting, shell and a real launch of each agent
    return root


@pytest.fixture(scope="session")
def evidence(iso_root):
    d = Path(os.environ.get("MALACLAW_ISOLATED_ORCA_EVIDENCE", iso_root / "evidence"))
    d.mkdir(parents=True, exist_ok=True)

    def record(name: str, data) -> None:
        (d / f"{name}.json").write_text(json.dumps(data, indent=1, default=str))
    return record


@pytest.fixture
def proof(iso_root, request, evidence):
    from proofs import Proof

    # The only place a fake agent may write is the runtime's work/ folder, so each test's files live there.
    tmp = iso_root / "work" / f"{request.node.name[:60]}-{time.time_ns()}"
    tmp.mkdir()
    p = Proof(iso_root, tmp, evidence)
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
