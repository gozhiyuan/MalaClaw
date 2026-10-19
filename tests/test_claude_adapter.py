import json
import os
import sys
from pathlib import Path

import pytest

from malaclaw import jobs, qualify
from malaclaw.adapters import get_adapter
from malaclaw.adapters.base import UsageReport
from malaclaw.adapters.claude_code import ARG_TEMPLATE, ClaudeCodeAdapter
from malaclaw.jobs import JobSpec, Limits, WorkspacePlan

FAKE = str(Path(__file__).parent / "fakes" / "fake_claude.py")


def events(tmp_path, *objs, trailing=""):
    p = tmp_path / "events.jsonl"
    p.write_text("".join(json.dumps(o) + "\n" for o in objs) + trailing)
    return p


INIT = {"type": "system", "subtype": "init", "session_id": "s1", "tools": ["Read", "Write"]}
ASSIST = {"type": "assistant", "message": {"id": "m1", "usage": {"input_tokens": 10, "output_tokens": 2,
                                                                  "cache_read_input_tokens": 1}}}
RESULT = {"type": "result", "subtype": "success", "is_error": False, "num_turns": 4, "session_id": "s1",
          "usage": {"input_tokens": 40, "output_tokens": 8, "cache_read_input_tokens": 3,
                    "cache_creation_input_tokens": 5}}


def test_command_contains_isolation_flags(tmp_path):
    a = ClaudeCodeAdapter(executable=FAKE)
    cmd = a.build_command(tmp_path, "do the thing", None)
    assert cmd[:3] == [FAKE, "-p", "do the thing"]
    for flag in ("--safe-mode", "--restricted", "--strict-mcp-config"):
        assert flag in cmd
    assert cmd[cmd.index("--tools") + 1] == "Read,Glob,Grep,Write,Edit"
    assert cmd[cmd.index("--permission-mode") + 1] == "dontAsk"
    assert "Write(out/**)" in cmd and "Bash" not in cmd
    assert "--model" not in cmd
    assert ClaudeCodeAdapter(executable=FAKE, model="m").build_command(tmp_path, "x", "m")[-2:] == ["--model", "m"]


def test_config_sha_changes_with_model_and_template(monkeypatch):
    a, b = ClaudeCodeAdapter(executable=FAKE), ClaudeCodeAdapter(executable=FAKE, model="other")
    assert a.config_sha() != b.config_sha()
    before = a.config_sha()
    monkeypatch.setattr("malaclaw.adapters.claude_code.ARG_TEMPLATE", ARG_TEMPLATE + ["--extra"])
    assert ClaudeCodeAdapter(executable=FAKE).config_sha() != before


def test_identity_records_version():
    ident = ClaudeCodeAdapter(executable=FAKE).executable_identity()
    assert ident["version"].startswith("2.1.302") and len(ident["sha256"]) == 64


def test_parse_result_known(tmp_path):
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(events(tmp_path, INIT, ASSIST, RESULT))
    assert r.known and r.turns == 4 and r.input_tokens == 40 and r.cache_write_tokens == 5
    assert r.session_id == "s1"


def test_parse_missing_result_unknown(tmp_path):
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(events(tmp_path, INIT, ASSIST, ASSIST))
    assert not r.known and r.turns is None
    assert r.input_tokens == 10  # same message id counted once
    assert ("input_tokens", 10, False) in r.as_usage_rows()


def test_truncated_last_line_ignored(tmp_path):
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(events(tmp_path, INIT, RESULT, trailing='{"type": "assi'))
    assert r.known


def test_missing_events_file_unknown(tmp_path):
    assert not ClaudeCodeAdapter(executable=FAKE).parse_events(tmp_path / "none.jsonl").known


@pytest.mark.parametrize("text,expected", [
    ("API Error: 429 rate limit exceeded", ("blocked", "provider_quota")),
    ("Claude usage limit reached", ("blocked", "provider_quota")),
    ("Invalid API key · Please run /login", ("blocked", "provider_auth")),
    ("something else broke", ("failed", "worker_error")),
])
def test_classify_failures(text, expected):
    a = ClaudeCodeAdapter(executable=FAKE)
    assert a.classify_failure(UsageReport(known=True, is_error=True, error_text=text), "", 1) == expected


def test_unqualified_blocks_admission(store, home):
    s = JobSpec(app="t", job_type="d", version="1", inputs={"a": "1"}, adapter="claude_code",
                adapter_options={"executable": FAKE}, prompt="p", workspace=WorkspacePlan(), outputs=[])
    adm = jobs.admit(store, home, s)
    assert (adm.exec_status, adm.reason) == ("blocked", "adapter_unqualified")


def _claude_spec(name="d"):
    return JobSpec(app="t", job_type=name, version="1", inputs={"a": name}, adapter="claude_code",
                   adapter_options={"executable": FAKE}, prompt="write", workspace=WorkspacePlan(),
                   outputs=["result.txt"], limits=Limits(wall_seconds=60))


def test_end_to_end_with_fake_claude(store, home, monkeypatch):
    monkeypatch.setenv("MALACLAW_ALLOW_TEST_QUALIFICATION", "1")
    qualify.write_test_qualification(home, ClaudeCodeAdapter(executable=FAKE))
    adm = jobs.submit(_claude_spec(), home=home, wait=True, timeout=60)
    st = jobs.status(store, home, adm.run_id)
    assert st["run"]["exec_status"] == "completed"
    assert st["usage"]["input_tokens"] == {"value": 300, "known": True}
    assert st["usage"]["turns"] == {"value": 3, "known": True}
    assert st["usage"]["invocations"] == {"value": 1, "known": True}
    assert st["attempts"][-1]["session_id"]


def test_quota_maps_to_blocked_with_partial(store, home, monkeypatch):
    monkeypatch.setenv("MALACLAW_ALLOW_TEST_QUALIFICATION", "1")
    monkeypatch.setenv("FAKE_CLAUDE_SCENARIO", "quota")
    qualify.write_test_qualification(home, ClaudeCodeAdapter(executable=FAKE))
    adm = jobs.submit(_claude_spec("q"), home=home, wait=True, timeout=60)
    r = store.get_run(adm.run_id)
    assert (r["exec_status"], r["reason"], r["artifact_status"]) == ("blocked", "provider_quota", "partial")


def test_test_qualification_requires_env(store, home, monkeypatch):
    monkeypatch.delenv("MALACLAW_ALLOW_TEST_QUALIFICATION", raising=False)
    a = ClaudeCodeAdapter(executable=FAKE)
    qualify.write_test_qualification(home, a)
    assert qualify.check(home, a)[0] is False


def test_parse_events_tolerates_string_messages(tmp_path):
    """Real Claude Code 2.1.302 emits system events whose `message` is a string (e.g. permission_denied)."""
    ev = tmp_path / "events.jsonl"
    ev.write_text("\n".join(json.dumps(e) for e in [
        {"type": "system", "subtype": "init", "session_id": "s"},
        {"type": "system", "subtype": "permission_denied", "message": "/x is outside the working directory"},
        {"type": "assistant", "message": "unexpected string"},
        {"type": "result", "subtype": "success", "num_turns": 1, "session_id": "s",
         "usage": {"input_tokens": 3, "output_tokens": 2}}]) + "\n")
    r = ClaudeCodeAdapter(executable=FAKE).parse_events(ev)
    assert r.known and r.input_tokens == 3
