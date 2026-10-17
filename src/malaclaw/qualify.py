"""Adapter qualification records. A configuration may run only with a `supported` record for its exact
config_sha. Live probes (`qualify_live`) produce records; nothing else does, except the test-only helper
which is honoured only when MALACLAW_ALLOW_TEST_QUALIFICATION=1."""

from __future__ import annotations

import json
import os
import time

from .home import Home


def _load(home: Home) -> dict:
    try:
        return json.loads(home.qualification_path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _save(home: Home, data: dict) -> None:
    tmp = home.qualification_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=1, sort_keys=True))
    os.replace(tmp, home.qualification_path)


def record_for(home: Home, adapter) -> dict | None:
    return _load(home).get(adapter.config_sha())


def check(home: Home, adapter) -> tuple[bool, str | None]:
    rec = record_for(home, adapter)
    if rec is None:
        return False, "no qualification record for this configuration"
    if rec.get("test_only") and os.environ.get("MALACLAW_ALLOW_TEST_QUALIFICATION") != "1":
        return False, "test-only qualification record"
    if rec.get("status") != "supported":
        failed = [k for k, v in rec.get("probes", {}).items() if not v.get("pass")]
        return False, "unsupported: failed probes " + ", ".join(failed)
    return True, None


def write_test_qualification(home: Home, adapter) -> None:
    data = _load(home)
    data[adapter.config_sha()] = {"status": "supported", "test_only": True, "at": time.time(), "probes": {}}
    _save(home, data)
