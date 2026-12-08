import json
import shlex
import subprocess
import sys
from pathlib import Path

import pytest

from malaclaw import cli, config

yaml = pytest.importorskip("yaml", reason="install malaclaw[config] for Application tests")

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "research-paper.yaml"


@pytest.fixture
def application_files(tmp_path):
    application = yaml.safe_load(EXAMPLE.read_text())
    manifest_path = EXAMPLE.parent / application["validators"]["manifest"]
    manifest = json.loads(manifest_path.read_text())
    application["validators"]["manifest"] = "validators.json"

    def write():
        path = tmp_path / "research paper.yaml"
        path.write_text(yaml.safe_dump(application))
        (tmp_path / "validators.json").write_text(json.dumps(manifest))
        return path

    return application, manifest, write


def test_research_paper_matches_mrmaliang_contract():
    # Phase 1 exit criterion: replace these provisional fixtures with the manifest
    # and report schema from a pinned MrMaLiang revision after its Phase 2 lands.
    application = config.load(EXAMPLE)
    assert application.contracts == {
        "sources": [("mrmaliang.sources.check", "deliverable")],
        "manuscript": [
            ("mrmaliang.manuscript.render", "producer"),
            ("mrmaliang.manuscript.package", "producer"),
            ("mrmaliang.citations.validate", "deliverable"),
            ("mrmaliang.readiness.validate", "advisory"),
        ],
    }
    example = yaml.safe_load(EXAMPLE.read_text())
    manifest_path = EXAMPLE.parent / example["validators"]["manifest"]
    manifest = json.loads(manifest_path.read_text())
    for name, mode in (check for contract in application.contracts.values() for check in contract):
        entry = application.validators[name]
        assert entry["gate"] is (mode == "deliverable")
        assert entry["network"] is False
        assert entry["timeout_seconds"] > 0
        schema = json.loads((manifest_path.parent / entry["report_schema"]).read_text())
        assert schema["properties"]["schema_version"]["const"] == manifest["schema_version"]
        assert schema["properties"]["status"]["enum"] == ["pass", "fail", "invalid", "blocked", "error"]
        assert schema["properties"]["status"]["enum"] == [entry["exit_codes"][str(i)] for i in range(5)]


def test_config_cli_is_read_only_and_plans_in_dependency_order(tmp_path, monkeypatch, capsys):
    def unexpected_call(*args, **kwargs):
        pytest.fail("config must not access the store or execute any command")

    home = tmp_path / "unused home"
    monkeypatch.setenv("MALACLAW_HOME", str(home))
    monkeypatch.setattr(cli, "get_home", unexpected_call)
    monkeypatch.setattr(subprocess, "Popen", unexpected_call)
    monkeypatch.chdir(tmp_path)

    assert cli.main(["config", "validate", str(EXAMPLE)]) == 0
    assert "research-paper" in capsys.readouterr().out
    assert cli.main(["config", "plan", str(EXAMPLE)]) == 0
    result = capsys.readouterr()
    commands = [shlex.split(line) for line in result.out.splitlines() if line and not line.startswith("#")]
    assert [command[2] for command in commands[:4]] == ["run-create", "task-create", "task-create", "worker-start"]
    gather, draft = commands[1:3]
    assert gather[gather.index("--task-title") + 1] == "gather"
    assert "--deps" not in gather
    assert draft[draft.index("--task-title") + 1] == "draft"
    assert json.loads(draft[draft.index("--deps") + 1]) == ["<task:gather>"]
    workers = [command for command in commands if command[2] == "worker-start"]
    assert [command[command.index("--task") + 1] for command in workers] == ["<task:gather>", "<task:draft>"]
    invocations = [command for command in commands if command[0] == "mrmaliang"]
    assert [command[1:3] for command in invocations] == [
        ["sources", "check"], ["manuscript", "render"], ["manuscript", "package"],
        ["citations", "validate"], ["readiness", "validate"],
    ]
    assert all("--json" in command and "--out" in command for command in invocations)
    assert result.err == ""
    assert list(tmp_path.iterdir()) == []


def test_config_requires_optional_yaml_dependency(monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, "yaml", None)
    assert cli.main(["config", "validate", str(EXAMPLE)]) == 2
    assert "Install 'malaclaw[config]'" in capsys.readouterr().err


def test_config_rejects_organization(application_files):
    application, _, write = application_files
    application["kind"] = "Organization"
    with pytest.raises(config.ConfigError, match="kind: Application"):
        config.load(write())


def test_installed_manifest_resolves_without_import(application_files, tmp_path, monkeypatch):
    application, _, write = application_files
    application["validators"]["manifest"] = "mrmaliang:validators.json"
    config_path = write()
    package = tmp_path / "mrmaliang"
    package.mkdir()
    (package / "__init__.py").write_text('raise RuntimeError("package code must not run")\n')
    (tmp_path / "validators.json").rename(package / "validators.json")
    metadata = tmp_path / "mrmaliang-1.0.0.dist-info"
    metadata.mkdir()
    (metadata / "RECORD").write_text("mrmaliang/validators.json,,\n")
    monkeypatch.syspath_prepend(str(tmp_path))
    assert "mrmaliang.citations.validate" in config.load(config_path).validators


@pytest.mark.parametrize("dependency, error", [("missing", "unknown entry"), ("draft", "dependency cycle")])
def test_invalid_task_dependencies(application_files, dependency, error):
    application, _, write = application_files
    application["jobs"]["gather"]["depends_on"] = [dependency]
    with pytest.raises(config.ConfigError, match=error):
        config.load(write())


@pytest.mark.parametrize("name, error", [
    ("mrmaliang.unknown.validate", "missing from the validator manifest"),
    ("mrmaliang.manuscript.render", "requires manifest gate: true"),
])
def test_invalid_deliverable_gate(application_files, name, error):
    application, _, write = application_files
    application["artifacts"]["sources"]["contract"]["validators"][0]["name"] = name
    with pytest.raises(config.ConfigError, match=error):
        config.load(write())


def test_unsupported_manifest_major(application_files):
    _, manifest, write = application_files
    manifest["schema_version"] = "2.0.0"
    with pytest.raises(config.ConfigError, match="unsupported validator manifest schema_version"):
        config.load(write())


def test_duplicate_yaml_keys_fail(application_files):
    _, _, write = application_files
    path = write()
    path.write_text(path.read_text() + "kind: Organization\n")
    with pytest.raises(config.ConfigError, match="duplicate YAML key"):
        config.load(path)
