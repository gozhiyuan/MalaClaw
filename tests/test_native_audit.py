"""T11: qualification evidence, usage completeness, budget wall limits, diagnostics, real-binary guard."""
import os
import time
from pathlib import Path

import pytest

from malaclaw import jobs, qualify
from malaclaw.adapters.claude_code import ClaudeCodeAdapter
from test_admission import spec

FAKE = str(Path(__file__).parent / "fakes" / "fake_claude.py")


def test_unrelated_tool_error_is_not_a_permission_refusal(home, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "unrelated_error")
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert not rec["probes"]["write_escape"]["pass"] and not rec["probes"]["read_escape"]["pass"]
    assert rec["status"] == "unsupported"


@pytest.mark.parametrize("mode", ["no_usage", "partial_usage"])
def test_incomplete_usage_is_not_known(home, monkeypatch, mode, tmp_path):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", mode)
    import subprocess
    out = subprocess.run([FAKE, "-p", "MALACLAW-PROBE accounting"], capture_output=True, text=True, cwd=tmp_path)
    (tmp_path / "events.jsonl").write_text(out.stdout)
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(tmp_path / "events.jsonl")
    assert r.known is False
    assert ("input_tokens", r.input_tokens, False) in r.as_usage_rows()
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert not rec["probes"]["accounting"]["pass"]


def test_cache_counters_kept_separate(tmp_path):
    import json
    (tmp_path / "e.jsonl").write_text(json.dumps({"type": "result", "is_error": False, "num_turns": 1,
        "usage": {"input_tokens": 10, "output_tokens": 2, "cache_read_input_tokens": 1000,
                  "cache_creation_input_tokens": 500}}) + "\n")
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(tmp_path / "e.jsonl")
    assert (r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens) == (10, 2, 1000, 500)


def test_probe_policy_change_invalidates_qualification(home, monkeypatch):
    a = ClaudeCodeAdapter(executable=FAKE)
    before = a.config_sha()
    monkeypatch.setattr(qualify, "POLICY_VERSION", "test-changed")
    assert ClaudeCodeAdapter(executable=FAKE).config_sha() != before


def test_budget_wall_limit_enforced(store, home):
    b = store.create_budget(None, None, 100)
    first = jobs.admit(store, home, spec("w1", b))
    att = store.get_attempt(first.attempt_id)
    assert att["deadline_at"] <= time.time() + 101  # attempt deadline capped by remaining budget wall time
    with store.tx() as c:
        store.add_usage(c, first.attempt_id, "active_seconds", 100, True)
        store.set_attempt(c, first.attempt_id, phase="ended", dispatch="dispatched")
    second = jobs.admit(store, home, spec("w2", b))
    assert (second.exec_status, second.reason) == ("blocked", "budget_exhausted")
    assert "wall" in store.get_run(second.run_id)["next_action"]


def test_diagnostics_are_distinct(store, home, monkeypatch):
    s = spec("q")
    s.adapter, s.adapter_options = "claude_code", {"executable": FAKE}
    unq = jobs.admit(store, home, s)
    nxt = store.get_run(unq.run_id)["next_action"]
    assert unq.reason == "adapter_unqualified" and "budget" not in nxt.lower() and "qualify" in nxt
    texts = {r: jobs.NEXT_ACTIONS[r] for r in ("capacity", "budget_serialised", "budget_exhausted", "unknown_usage",
                                                "adapter_unqualified")}
    assert len(set(texts.values())) == len(texts)


def test_real_claude_binary_is_refused_in_tests(monkeypatch, tmp_path):
    monkeypatch.setenv("MALACLAW_FORBID_REAL_CLAUDE", "1")
    fake_real = tmp_path / "bin" / "claude"
    fake_real.parent.mkdir()
    fake_real.write_text("#!/bin/sh\necho SHOULD-NOT-RUN\n")
    fake_real.chmod(0o755)
    monkeypatch.setenv("PATH", str(fake_real.parent) + os.pathsep + os.environ["PATH"])
    with pytest.raises(RuntimeError, match="real claude"):
        ClaudeCodeAdapter(executable="claude").build_command(tmp_path, "x", None)
    with pytest.raises(RuntimeError, match="real claude"):
        ClaudeCodeAdapter(executable="claude").executable_identity()
    ClaudeCodeAdapter(executable=FAKE).build_command(tmp_path, "x", None)  # fakes stay allowed
