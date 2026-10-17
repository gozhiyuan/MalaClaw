from pathlib import Path

import pytest

from malaclaw.adapters import get_adapter
from malaclaw.adapters.base import UsageReport


def test_script_adapter_command(tmp_path):
    a = get_adapter("script", {"argv": ["python3", "x.py"]})
    assert a.build_command(tmp_path, "do it", None) == ["python3", "x.py", "do it"]
    assert a.requires_qualification is False
    assert a.parse_events(tmp_path / "events.jsonl").known is True
    assert a.classify_failure(UsageReport(known=True), "", 1) == ("failed", "worker_error")


def test_script_config_sha_depends_on_argv():
    a = get_adapter("script", {"argv": ["a"]})
    b = get_adapter("script", {"argv": ["b"]})
    assert a.config_sha() != b.config_sha()


def test_usage_rows_turns_only_when_known():
    rows = UsageReport(known=False, input_tokens=4).as_usage_rows()
    assert ("turns", 0, False) not in rows and all(k != "turns" for k, _, _ in rows)
    assert ("input_tokens", 4, False) in rows
    assert ("invocations", 1, True) in rows
    rows = UsageReport(known=True, turns=3).as_usage_rows()
    assert ("turns", 3, True) in rows


def test_registry_unknown_adapter_raises():
    with pytest.raises(KeyError):
        get_adapter("nope", {})
