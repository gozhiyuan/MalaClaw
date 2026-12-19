"""Shared acceptance: exit-code mapping, report validation and the fenced publish order."""

import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
from pathlib import Path

import pytest

from helpers import make_attempt, make_run
from malaclaw import artifacts
from malaclaw.accept import Check, Contract, accept, evaluate, schema_errors
from malaclaw.jobs import JobSpec, WorkspacePlan, prepare_workdir

ROOT = Path(__file__).resolve().parents[1]
CONTRACT_DIR = ROOT / "tests" / "fixtures" / "mrmaliang"


def pinned_validators() -> dict:
    text = (ROOT / "examples" / "research-paper.yaml").read_text()
    return {"directory": str(CONTRACT_DIR),
            "revision": re.search(r"revision: ([0-9a-f]{40})", text).group(1),
            "sha256": dict(re.findall(r"^\s{4}(\S+): ([0-9a-f]{64})$", text, re.M))}


def contract(*checks: tuple[str, str]) -> Contract:
    inputs = {"mrmaliang.validate-bundle": {"bundle": "bundle"},
              "mrmaliang.validate-readiness": {"project": "."},
              "mrmaliang.validate-manuscript": {"manuscript": "m.md", "bundle": "bundle"},
              "mrmaliang.prepare-sources": {"sources": "bundle"},
              "mrmaliang.render": {"manuscript": "m.md", "assets": "assets"},
              "mrmaliang.package": {"project": "."},
              "mrmaliang.doctor": {}}
    return Contract.load(pinned_validators(), [
        {"name": n, "mode": m, "inputs": inputs[n]} for n, m in checks], Path("/"))


GATE = ("mrmaliang.validate-bundle", "deliverable")


@pytest.fixture
def out(tmp_path, fake_bin):
    d = tmp_path / "out"
    (d / "bundle").mkdir(parents=True)
    (d / "bundle" / "s.txt").write_text("source")
    return d


def run(out, monkeypatch, plan, *checks):
    monkeypatch.setenv("FAKE_MRMALIANG", json.dumps(plan))
    return evaluate(contract(*checks), out, out.parent / "reports", out.parent / "produced")


@pytest.mark.parametrize("code, outcome", [(0, "completed"), (1, "rejected"), (2, "rejected"), (3, "blocked"),
                                           (4, "error")])
def test_deliverable_gate_exit_codes(out, monkeypatch, code, outcome):
    result, results = run(out, monkeypatch, {"validate-bundle": {"exit": code}}, GATE)
    assert result == outcome
    assert results[0].exit_code == code


@pytest.mark.parametrize("plan, problem", [
    ({"report": "missing"}, "no report written"),
    ({"report": "malformed"}, "malformed report"),
    ({"exit": 7, "status": "error"}, "unknown exit code 7"),
    ({"exit": 0, "status": "fail"}, "does not match"),           # status disagrees with the exit code
    ({"exit": 1, "status": "pass"}, "does not match"),
    ({"exit": 2, "report": "missing"}, "no report written"),     # e.g. a refused report path
    ({"exit": 2, "status": "pass"}, "does not match"),
    ({"operation": "mrmaliang.validate-claims"}, "does not match"),
])
def test_unusable_results_are_errors_never_passes(out, monkeypatch, plan, problem):
    result, results = run(out, monkeypatch, {"validate-bundle": plan}, GATE)
    assert result == "error"
    assert any(problem in p for p in results[0].problems), results[0].problems


def test_a_mode_0600_report_is_read(out, monkeypatch):
    result, _ = run(out, monkeypatch, {}, GATE)
    report = out.parent / "reports" / "mrmaliang.validate-bundle.json"
    assert result == "completed" and report.stat().st_mode & 0o777 == 0o600


def test_timeout_is_an_error(out, monkeypatch):
    c = contract(GATE)
    c.entries["mrmaliang.validate-bundle"] = {**c.entries["mrmaliang.validate-bundle"], "timeout_seconds": 1}
    monkeypatch.setenv("FAKE_MRMALIANG", json.dumps({"validate-bundle": {"sleep": 30}}))
    result, results = evaluate(c, out, out.parent / "reports", out.parent / "produced")
    assert result == "error" and "timed out" in results[0].problems[0]


def test_report_schema_rejects_unknown_major(out, monkeypatch):
    # A report from an unknown major version fails the pinned schema and so cannot pass.
    report = json.loads((CONTRACT_DIR / "examples" / "pass.json").read_text())
    schema = json.loads((CONTRACT_DIR / "schemas" / "validator-report.schema.json").read_text())
    assert schema_errors(schema, report) == []
    assert schema_errors(schema, {**report, "schema_version": "2.0"})
    assert schema_errors(schema, {**report, "status": "fail"})  # a non-pass needs an error finding


def test_pinned_examples_validate_against_the_pinned_schema():
    schema = json.loads((CONTRACT_DIR / "schemas" / "validator-report.schema.json").read_text())
    for path in sorted((CONTRACT_DIR / "examples").glob("*.json")):
        assert schema_errors(schema, json.loads(path.read_text())) == [], path.name


def test_advisory_blocked_is_recorded_and_still_accepts(out, monkeypatch):
    result, results = run(out, monkeypatch, {"validate-readiness": {"exit": 3}},
                          GATE, ("mrmaliang.validate-readiness", "advisory"))
    assert result == "completed"
    assert [(r.mode, r.status, r.verdict) for r in results] == [
        ("deliverable", "pass", "accept"), ("advisory", "blocked", "blocked")]


def test_deliverable_blocked_blocks(out, monkeypatch):
    result, _ = run(out, monkeypatch, {"validate-bundle": {"exit": 3}},
                    GATE, ("mrmaliang.validate-readiness", "advisory"))
    assert result == "blocked"


def test_producer_without_gate_is_never_complete(out, monkeypatch):
    result, results = run(out, monkeypatch, {}, ("mrmaliang.prepare-sources", "producer"))
    assert (results[0].status, results[0].verdict) == ("pass", "accept")
    assert result == "no_gate"
    assert run(out, monkeypatch, {}, ("mrmaliang.validate-readiness", "advisory"))[0] == "no_gate"


def test_unimplemented_entry_is_refused_without_running(out, monkeypatch, tmp_path):
    assert run(out, monkeypatch, {}, ("mrmaliang.package", "producer"), GATE)[0] == "error"
    c = contract(GATE)
    c.entries["mrmaliang.validate-bundle"] = {**c.entries["mrmaliang.validate-bundle"], "implemented": False}
    log = tmp_path / "mrmaliang-calls.jsonl"
    log.unlink(missing_ok=True)
    result, results = evaluate(c, out, tmp_path / "reports", tmp_path / "produced")
    assert result == "error" and "not implemented" in results[0].problems[0]
    assert not log.exists()


def test_input_paths_cannot_escape_out(out, monkeypatch):
    c = Contract.load(pinned_validators(), [{"name": GATE[0], "mode": "deliverable",
                                             "inputs": {"bundle": "../elsewhere"}}], Path("/"))
    assert evaluate(c, out, out.parent / "reports", out.parent / "produced")[0] == "error"


# -- accept(): guard -> outputs -> validators -> fenced publish ----------------------------------------

def _staged(home, store, tmp_path, outputs=("bundle/s.txt",)):
    inp = tmp_path / "input.txt"
    inp.write_text("read only")
    spec = JobSpec(app="t", job_type="j", version="1", inputs={}, adapter="orca", prompt="p",
                   workspace=WorkspacePlan(readonly={"input.txt": str(inp)}), outputs=list(outputs))
    make_run(store)
    make_attempt(store, "run-1")
    wd = prepare_workdir(home, "att-1", spec, workdir=tmp_path / "stage")
    (wd / "out" / "bundle").mkdir()
    (wd / "out" / "bundle" / "s.txt").write_text("source")
    return spec, wd


def test_accept_publishes_complete_with_reports(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE))
    assert (v.outcome, v.kind) == ("completed", "complete")
    assert artifacts.latest(store, "run-1", ("complete",)) == v.sha
    reports = artifacts.artifact_path(home, artifacts.latest(store, "run-1", ("validation",)))
    assert json.loads((reports / "mrmaliang.validate-bundle.json").read_text())["status"] == "pass"


def test_accept_gate_error_publishes_rejected_not_complete(home, store, tmp_path, monkeypatch, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    monkeypatch.setenv("FAKE_MRMALIANG", json.dumps({"validate-bundle": {"exit": 4}}))
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE))
    assert v.outcome == "error" and v.run_status[:2] == ("failed", "validator_error")
    assert artifacts.latest(store, "run-1", ("complete",)) is None
    assert artifacts.latest(store, "run-1", ("rejected",)) == v.sha


def test_accept_order_guard_then_outputs(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path, outputs=("missing.txt",))
    assert accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE)).outcome == "invalid_output"
    (wd / "input.txt").chmod(0o644)
    (wd / "input.txt").write_text("tampered")
    assert accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE)).outcome == "workspace_violation"


def test_accept_refuses_a_stale_fence(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    with store.tx() as c:
        c.execute("UPDATE runs SET current_fence=2")
    with pytest.raises(artifacts.StaleFence):
        accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE))
    assert artifacts.latest(store, "run-1", ("complete", "rejected", "validation")) is None


def test_rewritten_guard_file_cannot_hide_a_violation(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    baseline = json.loads((wd / "guard.json").read_text())
    (wd / "input.txt").chmod(0o644)
    (wd / "input.txt").write_text("tampered")
    from malaclaw.jobs import guard_manifest
    (wd / "guard.json").write_text(json.dumps(guard_manifest(wd, spec)))  # the worker forges the baseline
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE), guard=baseline)
    assert v.outcome == "workspace_violation"


def test_validators_and_publish_use_a_private_snapshot(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(GATE))
    call = json.loads((tmp_path / "mrmaliang-calls.jsonl").read_text().splitlines()[-1])
    bundle = Path(call[call.index("--bundle") + 1])
    assert v.outcome == "completed" and not bundle.is_relative_to(wd.resolve())
    assert not bundle.exists()  # the snapshot is removed after acceptance


@pytest.mark.parametrize("check, problem", [
    ({"name": GATE[0], "mode": "gate", "inputs": {"bundle": "bundle"}}, "mode must be"),
    ({"name": "mrmaliang.prepare-sources", "mode": "deliverable", "inputs": {"sources": "s"}}, "gate: true"),
    ({"name": GATE[0], "mode": "producer", "inputs": {"bundle": "bundle"}}, "cannot be a producer"),
    ({"name": GATE[0], "mode": "deliverable", "inputs": {}}, "inputs must bind"),
    ({"name": GATE[0], "mode": "deliverable", "inputs": {"bundle": "b", "extra": "x"}}, "inputs must bind"),
    ({"name": "mrmaliang.unknown", "mode": "advisory", "inputs": {}}, "missing from the validator manifest"),
    ({"name": GATE[0], "mode": "deliverable", "inputs": {"bundle": "b"}, "gate": True}, "exactly the keys"),
    ({"name": GATE[0], "inputs": {"bundle": "b"}}, "exactly the keys"),
    ({"name": GATE[0], "mode": "deliverable", "inputs": ["bundle"]}, "inputs maps names to paths"),
    ("mrmaliang.validate-bundle", "exactly the keys"),
])
def test_contract_load_refuses_bad_checks(check, problem):
    from malaclaw.config import ConfigError

    with pytest.raises(ConfigError, match=problem):
        Contract.load(pinned_validators(), [check], Path("/"))


def test_validator_background_children_do_not_outlive_it(out, monkeypatch, tmp_path):
    import os
    import time

    pidfile = tmp_path / "child.pid"
    result, _ = run(out, monkeypatch, {"validate-bundle": {"child": str(pidfile)}}, GATE)
    assert result == "completed"
    pid = int(pidfile.read_text())
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.05)
    pytest.fail(f"background child {pid} survived its validator")


# -- producers: fresh output folders, exit 4, the Tectonic cache and the 0700 publish mode -------------

PREPARE = ("mrmaliang.prepare-sources", "producer")
RENDER = ("mrmaliang.render", "producer")


def _calls(tmp_path, verb):
    log = tmp_path / "mrmaliang-calls.jsonl"
    lines = log.read_text().splitlines() if log.exists() else []
    return [c for c in map(json.loads, lines) if c[0] == verb]


def test_exit_4_output_is_never_read_and_a_retry_gets_a_new_folder(out, monkeypatch, tmp_path):
    plan = {"prepare-sources": {"exit": 4, "leave_output": True}}  # output exists and looks complete
    for _ in range(2):
        result, results = run(out, monkeypatch, plan, PREPARE, GATE)
        assert result == "error" and results[0].status == "error" and len(results) == 1
        assert not (out.parent / "reports" / "outputs").exists()
    first, second = (Path(c[c.index("--out") + 1]) for c in _calls(tmp_path, "prepare-sources"))
    assert first != second and (first / "result.txt").exists() and (second / "result.txt").exists()
    assert first.parent == second.parent == (out.parent / "produced").resolve()


def test_a_non_empty_output_folder_is_refused_before_running(out, monkeypatch, tmp_path):
    from malaclaw import accept as accept_mod

    used = tmp_path / "used"
    used.mkdir()
    (used / "old.txt").write_text("earlier run")
    monkeypatch.setattr(accept_mod, "_fresh_out_dir", lambda scratch, name: used)
    result, results = run(out, monkeypatch, {}, PREPARE, GATE)
    assert result == "error" and "refused before running" in results[0].problems[0]
    assert results[0].exit_code is None and _calls(tmp_path, "prepare-sources") == []
    assert (used / "old.txt").read_text() == "earlier run"


@pytest.mark.parametrize("layout, problem", [
    ("absent", None), ("empty", None), ("non_empty", "not empty"), ("file", "not a directory"),
    ("report_inside", "inside the output folder"), ("out_inside_input", "overlaps input"),
    ("input_inside_out", "overlaps input"), ("report_is_input", "is an input"),
])
def test_producer_paths_are_checked(tmp_path, layout, problem):
    from malaclaw.accept import producer_paths_problem

    out_dir, report, inp = tmp_path / "o", tmp_path / "r.json", tmp_path / "in"
    inp.mkdir()
    if layout in ("empty", "non_empty", "report_inside", "input_inside_out"):
        out_dir.mkdir()
    if layout == "non_empty":
        (out_dir / "x").write_text("x")
    if layout == "file":
        out_dir.write_text("x")
    if layout == "report_inside":
        report = out_dir / "r.json"
    if layout == "out_inside_input":
        out_dir = inp / "o"
    if layout == "input_inside_out":
        inp = out_dir / "in"
    if layout == "report_is_input":
        report = inp
    found = producer_paths_problem(out_dir, report, [inp])
    assert (found is None) if problem is None else (problem in found), found


@pytest.fixture
def render_out(out):
    (out / "m.md").write_text("# Draft")
    (out / "assets").mkdir()
    return out


def engine_dir(d: Path, *names: str) -> Path:
    """A PATH directory with only the named PDF engines (empty stand-ins) and `ps`, which process waiting
    needs on Python before 3.13 on macOS."""
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir()
    (d / "ps").symlink_to(shutil.which("ps"))
    for n in names:
        (d / n).write_text("#!/bin/sh\nexit 0\n")
        (d / n).chmod(0o755)
    return d


@pytest.fixture
def engines(fake_bin, tmp_path, monkeypatch):
    """Put only the named PDF engines on PATH next to the fakes."""
    def use(*names):
        d = engine_dir(tmp_path / "engines", *names)
        monkeypatch.setenv("PATH", f"{fake_bin}{os.pathsep}{d}")
        monkeypatch.delenv("MRMALIANG_HOME", raising=False)
        monkeypatch.delenv("MALACLAW_TECTONIC_CACHE", raising=False)
    return use


def _cache(tmp_path, monkeypatch, populated=True, create=True):
    cache = tmp_path / "tectonic-cache"
    if create:
        cache.mkdir()
    if populated:
        (cache / "bundle.tar").write_text("synthetic cache")
    monkeypatch.setenv("MALACLAW_TECTONIC_CACHE", str(cache))
    return cache


def _render_output(out):
    return out.parent / "reports" / "outputs" / "mrmaliang.render"


def test_render_with_xelatex_needs_no_cache(render_out, monkeypatch, tmp_path, engines):
    engines("xelatex", "tectonic")  # xelatex comes first, as in MrMaLiang's probe
    result, results = run(render_out, monkeypatch, {}, RENDER, GATE)
    assert result == "completed" and results[0].delivery == "complete"
    used = Path((_render_output(render_out) / "cache.txt").read_text())
    assert used.name == ".no-tectonic-cache" and not used.exists()  # never a platform cache


def test_render_without_a_pdf_engine_is_html_only_and_partial(render_out, monkeypatch, engines):
    engines()
    result, results = run(render_out, monkeypatch, {}, RENDER, GATE)
    assert result == "partial_delivery" and (results[0].status, results[0].delivery) == ("pass", "partial")
    assert results[1].verdict == "accept"  # the gate passed, yet the run is not complete
    assert sorted(p.name for p in _render_output(render_out).iterdir()) == ["cache.txt", "manuscript.html"]


@pytest.mark.parametrize("cache", ["unset", "missing", "file"])
def test_render_with_tectonic_and_no_usable_cache_is_blocked_without_running(
        render_out, monkeypatch, tmp_path, engines, cache):
    engines("tectonic")
    if cache != "unset":
        path = _cache(tmp_path, monkeypatch, populated=False, create=False)
        if cache == "file":
            path.write_text("not a directory")
    result, results = run(render_out, monkeypatch, {}, RENDER, GATE)
    assert result == "blocked" and "Tectonic" in results[0].problems[0]
    assert _calls(tmp_path, "render") == []


def test_render_with_tectonic_and_an_empty_cache_is_blocked_once(render_out, monkeypatch, tmp_path, engines):
    engines("tectonic")
    _cache(tmp_path, monkeypatch, populated=False)
    result, results = run(render_out, monkeypatch, {}, RENDER, GATE)
    assert result == "blocked" and (results[0].exit_code, results[0].status) == (3, "blocked")
    assert len(_calls(tmp_path, "render")) == 1  # mapped to blocked, never retried


def test_render_with_tectonic_gets_the_configured_cache(render_out, monkeypatch, tmp_path, engines):
    engines("tectonic")
    cache = _cache(tmp_path, monkeypatch)
    result, results = run(render_out, monkeypatch, {}, RENDER, GATE)
    assert result == "completed" and results[0].delivery == "complete"
    assert (_render_output(render_out) / "cache.txt").read_text() == str(cache)


@pytest.mark.parametrize("record, engine", [
    ({"pdf_engine": {"name": "tectonic", "path": "/x", "sha256": "0" * 64, "version": "0.17"}}, "tectonic"),
    ({"pdf_engine": None}, None), ({}, "unknown"), ("not json", "unknown"),
])
def test_render_engine_follows_a_frozen_tool_record(tmp_path, record, engine):
    from malaclaw.accept import render_engine

    (tmp_path / "tools.json").write_text(record if isinstance(record, str) else json.dumps(record))
    assert render_engine({"MRMALIANG_HOME": str(tmp_path), "PATH": ""}) == engine


def test_partial_render_with_a_passing_gate_does_not_complete(home, store, tmp_path, monkeypatch, engines):
    engines()
    spec, wd = _staged(home, store, tmp_path)
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(RENDER, GATE))
    assert (v.outcome, v.kind) == ("partial_delivery", "partial")
    assert v.run_status[:2] == ("failed", "partial_delivery") and v.delivery == {"mrmaliang.render": "partial"}
    assert artifacts.latest(store, "run-1", ("complete",)) is None
    assert store.get_run("run-1")["artifact_status"] == "partial"
    reports = artifacts.artifact_path(home, artifacts.latest(store, "run-1", ("validation",)))
    assert json.loads((reports / "verdict.json").read_text())["delivery"] == {"mrmaliang.render": "partial"}
    assert (reports / "outputs" / "mrmaliang.render" / "manuscript.html").exists()  # kept for inspection


DOCTOR = ("mrmaliang.doctor", "producer")


@pytest.mark.parametrize("delivery", ["complete", "partial"])
def test_a_report_only_producer_does_not_hold_back_completion(out, monkeypatch, delivery):
    # doctor writes no folder, so only a producer that writes files can make a run partial
    result, results = run(out, monkeypatch, {"doctor": {"delivery": delivery}}, DOCTOR, GATE)
    assert result == "completed" and results[0].delivery == delivery


def test_a_report_only_producer_that_does_not_pass_stops_the_run(out, monkeypatch):
    result, results = run(out, monkeypatch, {"doctor": {"exit": 1}}, DOCTOR, GATE)
    assert result == "rejected" and len(results) == 1  # the gate never ran


def test_a_producer_report_without_delivery_is_a_schema_error(out, monkeypatch):
    # The pinned schema requires delivery on every producer report, so the delivery rule only sees valid ones.
    result, results = run(out, monkeypatch, {"doctor": {"delivery": None}}, DOCTOR, GATE)
    assert result == "error" and len(results) == 1
    assert "report schema: $: missing delivery" in results[0].problems

def test_partial_producer_without_a_gate_is_partial_not_no_gate(home, store, tmp_path, monkeypatch, fake_bin):
    monkeypatch.setenv("FAKE_MRMALIANG", json.dumps({"prepare-sources": {"delivery": "partial"}}))
    spec, wd = _staged(home, store, tmp_path)
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(PREPARE))
    assert (v.outcome, v.kind) == ("partial_delivery", "partial")
    assert v.delivery == {"mrmaliang.prepare-sources": "partial"}
    assert artifacts.latest(store, "run-1", ("complete",)) is None
    assert store.get_run("run-1")["artifact_status"] == "partial"
    reports = artifacts.artifact_path(home, artifacts.latest(store, "run-1", ("validation",)))
    assert (reports / "outputs" / "mrmaliang.prepare-sources" / "result.txt").exists()


# -- waiting for a validator without os.waitid (macOS before Python 3.13) needs ps --------------------

def test_without_waitid_ps_tells_when_the_validator_exits(out, monkeypatch):
    monkeypatch.delattr(os, "waitid", raising=False)
    assert run(out, monkeypatch, {"validate-bundle": {"sleep": 0.3}}, GATE)[0] == "completed"


def test_without_waitid_or_ps_the_validator_is_an_error_not_an_exit(out, monkeypatch, fake_bin, tmp_path):
    monkeypatch.delattr(os, "waitid", raising=False)
    monkeypatch.setenv("PATH", f"{fake_bin}{os.pathsep}{tmp_path / 'nothing'}")
    log = tmp_path / "calls.log"
    monkeypatch.setenv("FAKE_MRMALIANG_LOG", str(log))
    result, results = run(out, monkeypatch, {"validate-bundle": {"sleep": 30}}, GATE)
    assert result == "error" and results[0].exit_code is None
    assert any("`ps` could not be run" in p and "before Python 3.13" in p for p in results[0].problems), \
        results[0].problems
    assert not (out.parent / "reports" / "mrmaliang.validate-bundle.json").exists()  # stopped, never finished


def _fake_ps(tmp_path, monkeypatch, fake_bin, code, stdout):
    ps_dir = tmp_path / "ps bin"
    ps_dir.mkdir()
    (ps_dir / "ps").write_text(f"#!/bin/sh\nprintf '{stdout}'\nexit {code}\n")
    (ps_dir / "ps").chmod(0o755)
    monkeypatch.setenv("PATH", f"{fake_bin}{os.pathsep}{ps_dir}")


@pytest.mark.parametrize("code, stdout", [
    (1, ""), (0, ""), (0, "no state here"),
    (0, "Zqx"),       # a zombie letter followed by characters that are not flags
    (0, "hello"),     # one word, but not a state
    (0, "Ss Ss"),     # two states
])
def test_without_waitid_a_ps_without_a_usable_state_is_an_error_not_an_exit(out, monkeypatch, fake_bin, tmp_path,
                                                                            code, stdout):
    # `ps` exiting 1 ("no such process") or printing anything but one state must never count as exited or running.
    monkeypatch.delattr(os, "waitid", raising=False)
    _fake_ps(tmp_path, monkeypatch, fake_bin, code, stdout)
    result, results = run(out, monkeypatch, {"validate-bundle": {"sleep": 30}}, GATE)
    assert result == "error" and results[0].exit_code is None
    assert any("`ps` gave no usable state" in p and f"exit {code}" in p for p in results[0].problems), \
        results[0].problems
    assert not (out.parent / "reports" / "mrmaliang.validate-bundle.json").exists()  # stopped, never finished


@pytest.mark.parametrize("stat, exited", [
    ("Ss", False), ("R+", False), ("S<s", False), ("SN", False), ("Sl", False), ("D", False), ("I", False),
    ("U", False), ("T", False), ("t", False), ("Z", True), ("Z+", True), ("Zs", True),
    ("?", False), ("?E", False), ("?<Es", False),  # unreadable on macOS: not an exit, the wait goes on
])
def test_ps_states_parse_as_running_or_zombie(monkeypatch, stat, exited):
    from malaclaw import accept as accept_mod

    done = subprocess.CompletedProcess([], 0, f"{stat}\n".encode(), b"")
    monkeypatch.setattr(accept_mod.subprocess, "run", lambda *a, **k: done)
    assert accept_mod._ps_exited(12345) is exited


def test_without_waitid_an_unreadable_ps_state_keeps_waiting_until_the_validator_exits(out, monkeypatch, fake_bin,
                                                                                     tmp_path):
    # macOS ps can print "?<Es" for a child it cannot read yet; that is neither an exit nor an error
    from malaclaw import accept as accept_mod

    monkeypatch.delattr(os, "waitid", raising=False)
    real, seen = accept_mod.subprocess.run, []

    def flaky(argv, *a, **k):
        if argv[:2] == ["ps", "-o"] and len(seen) < 3:
            seen.append(argv)
            return subprocess.CompletedProcess(argv, 0, b"?<Es\n", b"")
        return real(argv, *a, **k)
    monkeypatch.setattr(accept_mod.subprocess, "run", flaky)
    result, results = run(out, monkeypatch, {"validate-bundle": {"exit": 0}}, GATE)
    assert len(seen) == 3 and result == "completed", results[0].problems


def test_without_waitid_undecodable_ps_output_is_an_error_and_the_validator_is_reaped(out, monkeypatch, fake_bin,
                                                                                    tmp_path):
    monkeypatch.delattr(os, "waitid", raising=False)
    _fake_ps(tmp_path, monkeypatch, fake_bin, 0, "\\377\\376Z")
    started = []

    class Recording(subprocess.Popen):
        def __init__(self, argv, *a, **k):
            super().__init__(argv, *a, **k)
            if Path(argv[0]).name == "mrmaliang":
                started.append(self)
    monkeypatch.setattr(subprocess, "Popen", Recording)
    result, results = run(out, monkeypatch, {"validate-bundle": {"sleep": 30}}, GATE)
    assert result == "error" and results[0].exit_code is None
    assert any("`ps` printed undecodable output" in p for p in results[0].problems), results[0].problems
    assert len(started) == 1 and started[0].returncode == -signal.SIGKILL  # stopped and waited for
    with pytest.raises(ProcessLookupError):  # reaped: the pid no longer exists, not even as a zombie
        os.kill(started[0].pid, 0)

# -- producer output must match its report byte for byte -----------------------------------------------

@pytest.mark.parametrize("plan, problem", [
    ({"extra_file": "extra.txt"}, "unlisted file in output: extra.txt"),
    ({"drop_file": "result.txt"}, "listed output missing: result.txt"),
    ({"tamper": "result.txt"}, "output changed: result.txt"),
    ({"bad_digest": True}, "out_dir digest does not match"),
])
def test_producer_output_that_differs_from_its_report_is_rejected(out, monkeypatch, plan, problem):
    result, results = run(out, monkeypatch, {"prepare-sources": plan}, PREPARE, GATE)
    assert result == "error" and len(results) == 1
    assert any(problem in p for p in results[0].problems), results[0].problems
    assert not (out.parent / "reports" / "outputs").exists()


def test_mismatched_output_is_not_published(home, store, tmp_path, monkeypatch, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    monkeypatch.setenv("FAKE_MRMALIANG", json.dumps({"prepare-sources": {"tamper": "result.txt"}}))
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(PREPARE, GATE))
    assert v.outcome == "error"
    reports = artifacts.artifact_path(home, artifacts.latest(store, "run-1", ("validation",)))
    assert not (reports / "outputs").exists()


def test_directory_digest_matches_the_pinned_golden_example():
    from malaclaw.accept import directory_digest, output_problems

    golden = json.loads((CONTRACT_DIR / "examples" / "directory-digest.json").read_text())
    files = {o["path"]: o["sha256"] for o in golden["outputs"]}
    assert directory_digest(files) == golden["directory_digests"][0]["sha256"]
    assert directory_digest({}) == hashlib.sha256(b"").hexdigest()
    assert output_problems(golden, files) == []


def test_accept_publishes_a_0700_producer_folder_and_cleans_up(home, store, tmp_path, fake_bin):
    spec, wd = _staged(home, store, tmp_path)
    (wd / "out" / "private").mkdir(mode=0o700)  # a 0700 folder the worker itself published
    (wd / "out" / "private" / "r.txt").write_text("rendered")
    v = accept(store, home, "run-1", "att-1", 1, wd, spec, contract(PREPARE, GATE))
    assert (v.outcome, v.kind) == ("completed", "complete")
    call = _calls(tmp_path, "prepare-sources")[0]
    produced = Path(call[call.index("--out") + 1])
    validation = artifacts.latest(store, "run-1", ("validation",))
    folder = artifacts.artifact_path(home, validation) / "outputs" / "mrmaliang.prepare-sources"
    assert folder.stat().st_mode & 0o777 == 0o700
    assert (folder / "result.txt").read_text() == "prepare-sources output\n"
    complete = artifacts.artifact_path(home, v.sha)
    assert (complete / "private" / "r.txt").read_text() == "rendered"
    assert artifacts.verify(home, validation) and artifacts.verify(home, v.sha)
    assert not produced.exists()  # the 0700 folder went with the private snapshot
    assert not any(p.name.startswith("accept-") for p in home.tmp.iterdir())
