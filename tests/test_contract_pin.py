"""The vendored MrMaLiang contract must match the pinned commit byte for byte."""

import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTRACT = ROOT / "tests" / "fixtures" / "mrmaliang"
EXAMPLE = ROOT / "examples" / "research-paper.yaml"
REVISION = "263acb4ffbf1196e5d8376d63c5a3e62ecdd74df"
# Prefixes checked against the upstream files at REVISION when the pin moved.
PREFIXES = {
    "validators.json": "011e0b8b",
    "schemas/validator-report.schema.json": "8ccf3b3a",
    "schemas/validators-manifest.schema.json": "4fd38b53",
    "examples/directory-digest.json": "4fc7d53d",
    "docs/validator-contract.md": "dcdb2a43",
}


def _pins() -> dict[str, str]:
    # Parsed without PyYAML so the check also runs in the core suite.
    text = EXAMPLE.read_text()
    return dict(re.findall(r"^\s{4}(\S+): ([0-9a-f]{64})$", text, re.M))


def test_example_pins_the_contract_revision():
    assert f"revision: {REVISION}" in EXAMPLE.read_text()


def test_vendored_contract_matches_pinned_digests():
    pins = _pins()
    from malaclaw.config import CONTRACT_FILES

    assert set(pins) == set(CONTRACT_FILES)
    for name, digest in pins.items():
        assert hashlib.sha256((CONTRACT / name).read_bytes()).hexdigest() == digest, name
    for name, prefix in PREFIXES.items():
        assert pins[name].startswith(prefix), name
