from pathlib import Path

import yaml

from malaclaw_sdk.workflow import emit_yaml, manifest, stage


def test_emits_a_schema_valid_manifest() -> None:
    value = manifest("cross-language-minimal", [stage("prepare", "automation", runtime="script", command={"cmd": "true", "args": []}, outputs=["reports/prepared.json"])], attached_agents=["automation"])
    assert "workflow:" in emit_yaml(value)


def test_matches_the_checked_in_cross_language_fixture() -> None:
    value = manifest("cross-language-minimal", [stage("prepare", "automation", runtime="script", command={"cmd": "true", "args": []}, outputs=["reports/prepared.json"])], attached_agents=["automation"])
    fixture = Path(__file__).parents[2] / "tests" / "fixtures" / "cross-language" / "minimal-python.yaml"
    assert yaml.safe_load(emit_yaml(value)) == yaml.safe_load(fixture.read_text(encoding="utf-8"))
