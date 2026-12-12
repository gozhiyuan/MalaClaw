import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
from pathlib import Path

import pytest

from malaclaw import cli, config

yaml = pytest.importorskip("yaml", reason="install malaclaw[config] for Application tests")

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "research-paper.yaml"
GOLDEN_PLAN = Path(__file__).parent / "fixtures" / "research-paper.plan.txt"
EXIT_STATUS = {"0": "pass", "1": "fail", "2": "invalid", "3": "blocked", "4": "error"}


@pytest.fixture
def application_files(tmp_path):
    application = yaml.safe_load(EXAMPLE.read_text())
    source = EXAMPLE.parent / application["validators"]["directory"]
    directory = tmp_path / "contract"
    shutil.copytree(source, directory)
    manifest_path = directory / "validators.json"
    manifest = json.loads(manifest_path.read_text())
    application["validators"]["directory"] = "contract"
    for folder in ("templates", "briefs"):
        shutil.copytree(EXAMPLE.parent / folder, tmp_path / folder)

    def write():
        path = tmp_path / "research paper.yaml"
        manifest_path.write_text(json.dumps(manifest))
        application["validators"]["sha256"]["validators.json"] = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        path.write_text(yaml.safe_dump(application))
        return path

    return application, manifest, write


def test_research_paper_matches_mrmaliang_contract():
    application = config.load(EXAMPLE)
    assert {artifact: [(entry.name, entry.mode) for entry in entries]
            for artifact, entries in application.contracts.items()} == {
        "sources": [("mrmaliang.validate-bundle", "deliverable")],
        "manuscript": [
            ("mrmaliang.render", "producer"),
            ("mrmaliang.package", "producer"),
            ("mrmaliang.validate-manuscript", "deliverable"),
            ("mrmaliang.validate-readiness", "advisory"),
        ],
    }
    example = yaml.safe_load(EXAMPLE.read_text())
    directory = EXAMPLE.parent / example["validators"]["directory"]
    manifest = json.loads((directory / "validators.json").read_text())
    assert application.exit_codes == EXIT_STATUS
    manifest_schema = json.loads((directory / "schemas/validators-manifest.schema.json").read_text())
    assert manifest_schema["properties"]["exit_codes"]["const"] == application.exit_codes
    assert set(application.validators) == {f"mrmaliang.{verb}" for verb in (
        "validate-bundle", "validate-manuscript", "validate-claims", "validate-assets", "validate-readiness",
        "prepare-sources", "render", "package", "doctor",
    )}
    for name, entry in application.validators.items():
        assert entry["gate"] is name.startswith("mrmaliang.validate-")
        assert entry["network"] is False
        assert entry["timeout_seconds"] > 0
        schema = json.loads((directory / entry["report_schema"]).read_text())
        assert re.fullmatch(schema["properties"]["schema_version"]["pattern"], manifest["schema_version"])
        assert set(schema["properties"]["status"]["enum"]) == set(application.exit_codes.values())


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
    assert result.out == GOLDEN_PLAN.read_text()
    commands = [shlex.split(line) for line in result.out.splitlines() if line and not line.startswith("#")]
    assert [command[2] for command in commands[:4]] == ["run-create", "task-create", "task-create", "worker-start"]
    gather, draft = commands[1:3]
    assert gather[gather.index("--task-title") + 1] == "gather"
    assert "--deps" not in gather
    assert draft[draft.index("--task-title") + 1] == "draft"
    assert json.loads(draft[draft.index("--deps") + 1]) == ["<task:gather>"]
    workers = [command for command in commands if command[2] == "worker-start"]
    assert [command[command.index("--task") + 1] for command in workers] == ["<task:gather>", "<task:draft>"]
    assert result.err == ""
    assert list(tmp_path.iterdir()) == []


def test_plan_distinguishes_lost_receipt_replay_from_fallback():
    application = config.load(EXAMPLE)
    lines = config.plan(application)
    starts = [index for index, line in enumerate(lines) if line.startswith("orca orchestration worker-start ")]

    for job, index in zip(application.jobs, starts, strict=True):
        primary = shlex.split(lines[index])
        assert primary[primary.index("--task") + 1] == f"<task:{job}>"
        assert "--retry-request" not in primary

        recovery = lines[index + 1].removeprefix("# If the start receipt is lost, use its Orca request ID: ")
        assert recovery == shlex.join([*primary[:-1], "--retry-request", "<orca_request_id>", primary[-1]])

        fallback = shlex.split(lines[index + 2].removeprefix("# Explicit fallback: "))
        assert fallback[:3] == primary[:3]
        assert fallback[fallback.index("--task") + 1] == f"<task:{job}>"
        assert fallback[fallback.index("--retry-of") + 1] == "<dispatch>"
        assert "--retry-request" not in fallback


def test_manifest_commands_require_explicit_trust(application_files, capsys):
    _, manifest, write = application_files
    argv = ["trusted validator", "validate-bundle", "one argument", "apostrophe's", "$literal", "   ", '"' + "[" * 70,
            "--bundle", "{bundle}", "--report", "{report}"]
    manifest["validators"][0]["command"] = argv
    for entry in manifest["validators"]:
        entry["implemented"] = True
    path = str(write())

    assert cli.main(["config", "plan", path]) == 0
    untrusted = capsys.readouterr().out
    assert "apostrophe" not in untrusted
    assert all(line.startswith(("#", "orca orchestration ")) for line in untrusted.splitlines() if line)
    assert "mrmaliang.validate-bundle" in untrusted

    assert cli.main(["config", "plan", "--trust-manifest", path]) == 0
    trusted = capsys.readouterr().out
    lines = [line for line in trusted.splitlines() if line and not line.startswith(("#", "orca orchestration "))]
    assert len(lines) == 5
    expected = [*argv[:-3], "<out:gather>/bundle", "--report",
                "<reports:gather:sources>/mrmaliang.validate-bundle.json"]
    assert lines[0] == shlex.join(expected)
    assert shlex.split(lines[0]) == expected
    manuscript = next(shlex.split(line) for line in lines if line.startswith("mrmaliang validate-manuscript "))
    assert manuscript[manuscript.index("--bundle") + 1] == "<staged artifact:draft:sources>/bundle"
    assert "--in" not in manuscript and "--json" not in manuscript


def test_trust_manifest_still_refuses_unimplemented_entries(capsys):
    assert cli.main(["config", "plan", "--trust-manifest", str(EXAMPLE)]) == 0
    output = capsys.readouterr().out
    assert output.count("[refused: not implemented]") == 2
    assert "producer (mrmaliang.render) [refused: not implemented]" in output
    assert "producer (mrmaliang.package) [refused: not implemented]" in output
    assert not any(line.startswith(("mrmaliang render ", "mrmaliang package ")) for line in output.splitlines())


def test_config_rejects_unsupported_kind(application_files):
    application, _, write = application_files
    application["kind"] = "Unsupported"
    with pytest.raises(config.ConfigError, match="kind: Application"):
        config.load(write())


def test_contract_directory_resolves_without_package_import(application_files, tmp_path, monkeypatch):
    _, _, write = application_files
    package = tmp_path / "mrmaliang"
    package.mkdir()
    (package / "__init__.py").write_text('raise RuntimeError("package code must not run")\n')
    monkeypatch.syspath_prepend(str(tmp_path))
    assert "mrmaliang.validate-manuscript" in config.load(write()).validators


@pytest.mark.parametrize("dependency, error", [("missing", "unknown entry"), ("draft", "dependency cycle")])
def test_invalid_task_dependencies(application_files, dependency, error):
    application, _, write = application_files
    application["jobs"]["gather"]["depends_on"] = [dependency]
    with pytest.raises(config.ConfigError, match=error):
        config.load(write())


def test_artifact_input_requires_a_dependency_path(application_files):
    application, _, write = application_files
    application["jobs"]["draft"].pop("depends_on")
    with pytest.raises(config.ConfigError, match="needs a depends_on path.*artifact:sources"):
        config.load(write())

    application["jobs"]["review"] = {"role": "researcher", "brief": "briefs/gather.md", "depends_on": ["gather"]}
    application["jobs"]["draft"]["depends_on"] = ["review"]
    assert list(config.load(write()).jobs) == ["gather", "review", "draft"]


@pytest.mark.parametrize("name, error", [
    ("mrmaliang.unknown", "missing from the validator manifest"),
    ("mrmaliang.render", "requires manifest gate: true"),
])
def test_invalid_deliverable_gate(application_files, name, error):
    application, _, write = application_files
    application["artifacts"]["sources"]["contract"]["validators"][0]["name"] = name
    with pytest.raises(config.ConfigError, match=error):
        config.load(write())


def test_unsupported_manifest_major(application_files):
    _, manifest, write = application_files
    manifest["schema_version"] = "2.0"
    with pytest.raises(config.ConfigError, match="unsupported validator manifest schema_version"):
        config.load(write())


def test_known_major_allows_new_manifest_fields(application_files):
    _, manifest, write = application_files
    manifest["schema_version"] = "1.1"
    manifest["future_metadata"] = {}
    manifest["validators"][0]["future_field"] = [True]
    assert config.load(write()).exit_codes == EXIT_STATUS


@pytest.mark.parametrize("filename", config.CONTRACT_FILES)
def test_pins_each_contract_file(application_files, filename):
    _, _, write = application_files
    path = write()
    contract_file = path.parent / "contract" / filename
    contract_file.write_bytes(contract_file.read_bytes() + b"\n")
    with pytest.raises(config.ConfigError, match=f"SHA-256 mismatch.*{re.escape(filename)}"):
        config.load(path)


def test_duplicate_yaml_keys_fail(application_files):
    _, _, write = application_files
    path = write()
    path.write_text(path.read_text() + "kind: Application\n")
    with pytest.raises(config.ConfigError, match="duplicate YAML key"):
        config.load(path)


def test_yaml_alias_graph_is_rejected_before_construction(tmp_path, monkeypatch):
    def skip_construction(self, node):
        # A regression should fail without constructing or formatting the graph.
        return {}

    monkeypatch.setattr(yaml.SafeLoader, "construct_document", skip_construction)
    # Nine layers of ten references would expand a single scalar to a billion.
    lines = ["level0: &level0 [text]"]
    for level in range(1, 10):
        references = ", ".join([f"*level{level - 1}"] * 10)
        lines.append(f"level{level}: &level{level} [{references}]")
    path = tmp_path / "aliases.yaml"
    path.write_text("\n".join(lines) + "\n")
    assert path.stat().st_size < config.MAX_CONFIG_BYTES

    with pytest.raises(config.ConfigError, match="^YAML aliases are not supported$"):
        config.load(path)


def test_unbound_yaml_alias_is_rejected(tmp_path):
    path = tmp_path / "unbound.yaml"
    path.write_text("metadata: *missing\n")
    with pytest.raises(config.ConfigError, match="^YAML aliases are not supported$"):
        config.load(path)


def test_yaml_alias_in_application_is_rejected_by_cli(application_files, capsys):
    application, _, write = application_files
    roles = application["roles"]
    roles["writer"]["agent"] = roles["researcher"]["agent"]
    path = write()

    assert cli.main(["config", "validate", str(path)]) == 2
    result = capsys.readouterr()
    assert result.err == f"{path}: YAML aliases are not supported\n"
    assert result.out == ""


@pytest.mark.parametrize("location, typo", [
    ((), "role"),
    (("metadata",), "namee"),
    (("validators",), "manifests"),
    (("validators", "sha256"), "other.json"),
    (("roles", "researcher"), "templates"),
    (("roles", "researcher", "agent"), "agent_primary"),
    (("artifacts", "manuscript"), "path"),
    (("artifacts", "manuscript", "contract"), "validator"),
    (("artifacts", "manuscript", "contract", "validators", 0), "gates"),
    (("artifacts", "manuscript", "contract", "producers", 0), "gate"),
    (("artifacts", "manuscript", "contract", "producers", 0, "inputs", "manuscript"), "paths"),
    (("jobs", "draft"), "depend_on"),
    (("jobs", "draft", "limits"), "wall"),
])
def test_unknown_keys_fail_at_all_schema_levels(application_files, location, typo):
    application, _, write = application_files
    mapping = application
    for key in location:
        mapping = mapping[key]
    mapping[typo] = None
    with pytest.raises(config.ConfigError, match=rf"\.{typo} is an unknown key"):
        config.load(write())


@pytest.mark.parametrize("key", ["groups", "policies", "automations", "owns"])
def test_deferred_fields_are_not_supported_yet(application_files, key):
    application, _, write = application_files
    mapping = application["roles"]["researcher"] if key == "owns" else application
    mapping[key] = None
    with pytest.raises(config.ConfigError, match=rf"\.{key} is not supported yet"):
        config.load(write())


@pytest.mark.parametrize("value", ["2026-02-31", "!!timestamp abc", "!!bool abc", "!!int ''", "!!float ''"])
def test_yaml_constructor_error_is_reported_by_cli(tmp_path, capsys, value):
    path = tmp_path / "bad-value.yaml"
    path.write_text(f"apiVersion: malaclaw/v1\nkind: Application\nmetadata: {{version: {value}}}\n")
    assert cli.main(["config", "validate", str(path)]) == 2
    result = capsys.readouterr()
    assert "cannot load YAML" in result.err
    assert "Traceback" not in result.err
    assert result.out == ""


@pytest.mark.parametrize("target", ["YAML", "manifest"])
@pytest.mark.parametrize("problem", ["size", "depth", "FIFO", "device symlink"])
def test_config_input_bounds(application_files, target, problem):
    application, _, write = application_files
    config_path = write()
    path = config_path if target == "YAML" else config_path.parent / "contract" / "validators.json"
    if problem == "size":
        limit = config.MAX_CONFIG_BYTES if target == "YAML" else config.MAX_MANIFEST_BYTES
        path.write_bytes(b" " * (limit + 1))
        error = "byte limit"
    elif problem == "depth":
        depth = config.MAX_PARSE_DEPTH + 1
        path.write_text("[" * depth + "0" + "]" * depth)
        if target == "manifest":
            application["validators"]["sha256"]["validators.json"] = hashlib.sha256(path.read_bytes()).hexdigest()
            config_path.write_text(yaml.safe_dump(application))
        error = "nesting depth limit"
    else:
        path.unlink()
        if problem == "FIFO":
            os.mkfifo(path)
        else:
            path.symlink_to(os.devnull)
        error = "must be a regular file"
    with pytest.raises(config.ConfigError, match=error):
        config.load(config_path)


def test_validator_inputs_must_match_the_artifact_paths(application_files):
    application, _, write = application_files
    contract = application["artifacts"]["sources"]["contract"]["validators"][0]
    contract["inputs"]["bundle"]["path"] = "other/private"
    with pytest.raises(config.ConfigError, match="outside the artifact paths"):
        config.load(write())

    contract["inputs"]["bundle"]["path"] = "bundle/subdir"
    assert config.load(write()).contracts["sources"][0].inputs["bundle"] == ("sources", "bundle/subdir")

    contract["inputs"]["bundle"]["path"] = "bundle/*"
    with pytest.raises(config.ConfigError, match="concrete directory path without globs"):
        config.load(write())


def test_declared_output_requires_a_producing_job(application_files):
    application, _, write = application_files
    application["jobs"]["draft"].pop("outputs")
    with pytest.raises(config.ConfigError, match="artifacts.manuscript must appear in at least one job's outputs"):
        config.load(write())


@pytest.mark.parametrize("missing", ["briefs/draft.md", "templates/roles/researcher.md"])
def test_missing_yaml_relative_reference(application_files, missing):
    _, _, write = application_files
    path = write()
    (path.parent / missing).unlink()
    with pytest.raises(config.ConfigError, match="existing file relative to the YAML file"):
        config.load(path)


@pytest.mark.parametrize("value", ["input:", "input:../brief.md", "input:/brief.md"])
def test_input_prefix_requires_a_relative_path(application_files, value):
    application, _, write = application_files
    application["jobs"]["gather"]["inputs"]["brief"] = value
    with pytest.raises(config.ConfigError, match="must be a nonempty relative path"):
        config.load(write())


@pytest.mark.parametrize("value", ["artifcat:sources", "Artifact:sources", "inputs:brief.md", "https://x.test/a"])
def test_unknown_input_prefix_fails(application_files, value):
    application, _, write = application_files
    application["jobs"]["gather"]["inputs"]["brief"] = value
    with pytest.raises(config.ConfigError, match="unknown input prefix"):
        config.load(write())


@pytest.mark.parametrize("value", ["notes.md", "./a:b.md", "/srv/notes.md", "docs/a:b.md"])
def test_bare_local_input_paths_are_allowed(application_files, value):
    application, _, write = application_files
    application["jobs"]["gather"]["inputs"]["brief"] = value
    assert config.load(write()).jobs["gather"]["inputs"]["brief"] == value


def test_manifest_command_arguments_must_be_nonempty(application_files):
    _, manifest, write = application_files
    manifest["validators"][0]["command"].insert(2, "")
    with pytest.raises(config.ConfigError, match="arguments must be nonempty"):
        config.load(write())


def test_manifest_gate_cannot_be_used_as_a_producer(application_files):
    application, _, write = application_files
    contract = application["artifacts"]["manuscript"]["contract"]
    producer = contract["validators"].pop(0)
    producer.pop("gate")
    contract["producers"].append(producer)
    contract["validators"][0].pop("after")
    with pytest.raises(config.ConfigError, match="is a manifest gate and cannot be a producer"):
        config.load(write())
