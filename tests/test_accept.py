"""Shared acceptance: exit-code mapping, report validation and the fenced publish order."""

import json
import re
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
              "mrmaliang.prepare-sources": {"sources": "bundle"}}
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
    ({"operation": "mrmaliang.validate-claims"}, "does not match"),
])
def test_unusable_results_are_errors_never_passes(out, monkeypatch, plan, problem):
    result, results = run(out, monkeypatch, {"validate-bundle": plan}, GATE)
    assert result == "error"
    assert any(problem in p for p in results[0].problems), results[0].problems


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
    # Producers are not implemented at the pinned commit; pretend a later pin ships one.
    c = contract(("mrmaliang.prepare-sources", "producer"))
    c.entries["mrmaliang.prepare-sources"] = {**c.entries["mrmaliang.prepare-sources"], "implemented": True}
    monkeypatch.setenv("FAKE_MRMALIANG", "{}")
    result, results = evaluate(c, out, out.parent / "reports", out.parent / "produced")
    assert (results[0].status, results[0].verdict) == ("pass", "accept")
    assert result == "no_gate"
    assert run(out, monkeypatch, {}, ("mrmaliang.validate-readiness", "advisory"))[0] == "no_gate"


def test_unimplemented_entry_is_refused_without_running(out, monkeypatch, tmp_path):
    assert run(out, monkeypatch, {}, ("mrmaliang.prepare-sources", "producer"), GATE)[0] == "error"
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
