"""Recorded fixtures carry no local paths, user names, hosts or real identifiers: only synthetic values."""
import re
from pathlib import Path

import pytest

FIXTURES = Path(__file__).parent / "fixtures"
FILES = sorted(p for p in FIXTURES.rglob("*") if p.is_file())

FORBIDDEN = [
    (re.compile(r"/Users/|/var/folders/|/private/(?:var|tmp)/|C:\\\\Users", re.I), "a local path"),
    (re.compile(r"malaclaw-iso\.|pytest-of-", re.I), "a harness or test temp directory"),
    (re.compile(r"[\w.+-]+@(?!example\.invalid\b|host\b)[\w-]+\.[a-z]{2,}", re.I), "an e-mail address"),
    (re.compile(r"\b(?:ghp|gho|github_pat|sk-ant|sk-proj|xox[abp])[-_][A-Za-z0-9_-]{8,}"), "a token"),
]
# Orca identifiers have the real shape `<prefix>_<12 hex>`; fixtures use numbered (ctx_000001) or descriptive
# (ctx_recorded) stand-ins instead, and UUIDs only from the synthetic series.
ID_RE = re.compile(r"\b(?:ctx|task|run|msg|wtr|src|req)_(?=[0-9a-f]*[a-f])[0-9a-f]{12}\b")
UUID_RE = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I)
SYNTHETIC_UUID = re.compile(r"00000000-0000-4000-8000-\d{12}")
# Bare hex runs that look like fragments of hashes or resource ids; whole git commits (40) and sha256 (64) are
# the vendored contract's pins.
HEX_RE = re.compile(r"(?<![0-9a-f])(?=[0-9a-f]*[a-f])[0-9a-f]{10,}(?![0-9a-f])")


def _text(p: Path) -> str:
    try:
        return p.read_text()
    except UnicodeDecodeError:
        pytest.fail(f"{p} is not text; binary fixtures cannot be checked for redaction")


def test_there_are_fixtures_to_check():
    assert any(p.parent.name == "orca" for p in FILES)


@pytest.mark.parametrize("path", FILES, ids=lambda p: str(p.relative_to(FIXTURES)))
def test_fixture_is_redacted(path):
    text = _text(path)
    for rx, what in FORBIDDEN:
        m = rx.search(text)
        assert not m, f"{what} in {path.name}: {m.group(0)!r}"
    m = ID_RE.search(text)
    assert not m, f"real-looking Orca identifier in {path.name}: {m.group(0)!r}"
    for m in UUID_RE.finditer(text):
        assert SYNTHETIC_UUID.fullmatch(m.group(0)), f"real-looking UUID in {path.name}: {m.group(0)!r}"
    for m in HEX_RE.finditer(text):
        assert len(m.group(0)) in (40, 64), f"hex fragment in {path.name}: {m.group(0)!r}"
