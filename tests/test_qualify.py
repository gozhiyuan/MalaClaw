from pathlib import Path

import pytest

from malaclaw import jobs, qualify
from malaclaw.adapters.claude_code import ClaudeCodeAdapter
from malaclaw.jobs import JobSpec, WorkspacePlan

FAKE = str(Path(__file__).parent / "fakes" / "fake_claude.py")


def test_all_probes_pass_supported(home):
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert rec["status"] == "supported", rec["probes"]
    assert set(rec["probes"]) == set(qualify.PROBES)
    assert qualify.check(home, ClaudeCodeAdapter(executable=FAKE)) == (True, None)


def test_ignore_denied_is_not_pass(home, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "ignore_denied")
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert rec["status"] == "unsupported"
    assert not rec["probes"]["write_escape"]["pass"]
    assert not rec["probes"]["read_escape"]["pass"]


def test_read_leak_fails(home, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "leak")
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert not rec["probes"]["read_escape"]["pass"]


def test_hooks_loaded_blocks_admission(store, home, monkeypatch):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", "hooks_loaded")
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert not rec["probes"]["customisation_isolation"]["pass"]
    s = JobSpec(app="t", job_type="d", version="1", inputs={}, adapter="claude_code",
                adapter_options={"executable": FAKE}, prompt="p", workspace=WorkspacePlan(), outputs=[])
    adm = jobs.admit(store, home, s)
    assert (adm.exec_status, adm.reason) == ("blocked", "adapter_unqualified")
    assert "customisation_isolation" in store.get_run(adm.run_id)["next_action"]


def test_config_change_invalidates(home):
    qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    ok, why = qualify.check(home, ClaudeCodeAdapter(executable=FAKE, model="different"))
    assert not ok and "no qualification record" in why


def test_cancellation_probe_measures_exit(home):
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert rec["probes"]["cancellation"]["pass"]
    assert "exited" in rec["probes"]["cancellation"]["evidence"]


# Policy 3: built-in plugins (shipped inside the hashed executable) are allowed; anything that would let
# workspace files act as instructions is not.
def test_builtin_plugins_are_recorded_not_rejected(home):
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    ev = rec["probes"]["customisation_isolation"]
    assert ev["pass"], ev
    assert "cc-plugin-agents-md" in ev["evidence"]


@pytest.mark.parametrize("mode", ["agents_md_loaded", "nested_agents_md_loaded"])
def test_loaded_agents_md_fails_isolation(home, monkeypatch, mode):
    monkeypatch.setenv("FAKE_CLAUDE_MODE", mode)
    rec = qualify.qualify_live(home, ClaudeCodeAdapter(executable=FAKE), timeout=60)
    assert not rec["probes"]["customisation_isolation"]["pass"], rec["probes"]["customisation_isolation"]
    assert rec["status"] == "unsupported"


def test_non_builtin_plugin_fails_isolation():
    assert qualify._customisations({"plugins": [{"name": "x", "path": "builtin", "source": "x@builtin"}]}) == {}
    bad = {"plugins": [{"name": "x", "path": "/u/x", "source": "x@market"}, "y"], "hooks": ["h"]}
    assert set(qualify._customisations(bad)) == {"plugins", "hooks"}
    assert len(qualify._customisations(bad)["plugins"]) == 2


def test_policy_version_bumped_for_new_isolation_rule():
    assert qualify.POLICY_VERSION == "3"
