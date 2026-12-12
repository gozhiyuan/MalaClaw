"""Shared, backend-independent acceptance of a finished attempt's output.

Order: guard manifest -> required outputs -> contract validators -> fenced publish. Validators come from a
pinned MrMaLiang manifest and run by name as subprocesses; the exit code and the JSON report decide the
result. Nothing nonzero is ever a pass, and output is `complete` only after a deliverable gate passed.

Producers that write files get a fresh output folder per invocation, which must be absent or empty, with
the report outside it. Their output is read only after a `pass`; anything else, exit 4 above all, leaves it
unread, and a retry gets a new folder. A passing producer's folder is published inside the validation
artifact under `outputs/<name>/`. `render` needs a pre-provisioned Tectonic cache named by
`MALACLAW_TECTONIC_CACHE`; acceptance never downloads one.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path, PurePosixPath

from . import artifacts, procs
from .jobs import GUARD_FILE, JobSpec, guard_manifest

STATUS_VERDICT = {"pass": "accept", "fail": "rejected", "invalid": "rejected", "blocked": "blocked", "error": "error"}
TECTONIC_CACHE_ENV = "MALACLAW_TECTONIC_CACHE"
RUN_STATUS = {
    "completed": ("completed", None, None),
    "rejected": ("failed", "invalid_output", "A deliverable gate rejected the output; it is kept as rejected."),
    "blocked": ("blocked", "validator_blocked", "A required validator check or tool is unavailable. This is an "
                "environment problem, not a verdict on the output. Fix it, then resume."),
    "error": ("failed", "validator_error", "A validator failed operationally; the output was not accepted."),
    "no_gate": ("failed", "no_gate", "No deliverable gate validator passed, so the output cannot be complete."),
    "invalid_output": ("failed", "invalid_output", "Required outputs are missing; the candidate is preserved."),
    "workspace_violation": ("failed", "workspace_violation", "Files outside out/ were modified; output was "
                            "preserved as rejected."),
}


@dataclass
class Check:
    name: str
    mode: str                     # producer | deliverable | advisory
    inputs: dict[str, str]        # manifest input name -> path relative to out/


@dataclass
class Contract:
    entries: dict                 # manifest entries by name
    exit_codes: dict[str, str]    # "0".."4" -> status
    report_schema: dict
    checks: list[Check]
    tectonic_cache: str | None = None   # pre-provisioned cache handed to `render` as TECTONIC_CACHE_DIR

    @classmethod
    def load(cls, validators: dict, checks: list[dict], base: Path) -> "Contract":
        """`validators` is the pinned block of an Application (directory, revision, sha256). The Tectonic
        cache comes from $MALACLAW_TECTONIC_CACHE of the accepting process."""
        from . import config

        entries, exit_codes = config._load_contract(validators, base)
        schema = json.loads((base / validators["directory"] / config.REPORT_SCHEMA).read_text())
        parsed = [_check(c) for c in checks] if isinstance(checks, list) else None
        if parsed is None:
            raise config.ConfigError("checks must be a list")
        for check in parsed:
            entry = entries.get(check.name)
            if entry is None:
                raise config.ConfigError(f"{check.name!r} is missing from the validator manifest")
            if check.mode not in ("producer", "deliverable", "advisory"):
                raise config.ConfigError(f"{check.name}: mode must be producer, deliverable or advisory")
            if check.mode == "deliverable" and not entry["gate"]:
                raise config.ConfigError(f"{check.name}: a deliverable gate requires manifest gate: true")
            if check.mode == "producer" and entry["gate"]:
                raise config.ConfigError(f"{check.name}: a manifest gate cannot be a producer")
            expected = {i["name"] for i in entry["inputs"]}
            if set(check.inputs) != expected:
                raise config.ConfigError(f"{check.name}: inputs must bind exactly {sorted(expected)}")
        return cls(entries, exit_codes, schema, parsed, os.environ.get(TECTONIC_CACHE_ENV) or None)


def _check(raw) -> Check:
    """Build a Check from job data, refusing unknown or missing keys and wrong types as a bad contract."""
    from . import config

    keys = {"name", "mode", "inputs"}
    if not isinstance(raw, dict) or set(raw) != keys:
        got = sorted(raw) if isinstance(raw, dict) else type(raw).__name__
        raise config.ConfigError(f"each check needs exactly the keys {sorted(keys)}, got {got}")
    inputs = raw["inputs"]
    if not (isinstance(raw["name"], str) and isinstance(raw["mode"], str) and isinstance(inputs, dict)
            and all(isinstance(k, str) and isinstance(v, str) for k, v in inputs.items())):
        raise config.ConfigError(f"check {raw['name']!r}: name and mode are strings, inputs maps names to paths")
    return Check(raw["name"], raw["mode"], dict(inputs))


@dataclass
class CheckResult:
    name: str
    mode: str
    verdict: str                  # accept | rejected | blocked | error
    status: str | None = None
    exit_code: int | None = None
    problems: list[str] = field(default_factory=list)


@dataclass
class Verdict:
    outcome: str                  # completed | rejected | blocked | error | no_gate | invalid_output | ...
    run_status: tuple
    kind: str | None              # artifact kind published, if any
    sha: str | None = None
    results: list[CheckResult] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)


# -- report schema (the JSON Schema subset the pinned MrMaLiang schemas use) ----------------------------

_TYPES = {"object": dict, "array": list, "string": str, "boolean": bool, "null": type(None)}
_IGNORED = {"$schema", "$id", "$defs", "title", "description", "$comment"}
_KNOWN = {"type", "const", "enum", "pattern", "minLength", "required", "properties", "additionalProperties",
          "propertyNames", "items", "uniqueItems", "contains", "allOf", "if", "then", "not", "$ref"}


def _is_type(value, name: str) -> bool:
    if name == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if name == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return isinstance(value, _TYPES[name]) and not (name != "boolean" and isinstance(value, bool))


def schema_errors(schema: dict, value, root: dict | None = None, at: str = "$") -> list[str]:
    root = root if root is not None else schema
    unknown = set(schema) - _KNOWN - _IGNORED
    if unknown:
        return [f"{at}: unsupported schema keyword(s) {sorted(unknown)}"]
    errs: list[str] = []
    if "$ref" in schema:
        node = root
        for part in schema["$ref"].removeprefix("#/").split("/"):
            node = node[part]
        errs += schema_errors(node, value, root, at)
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_is_type(value, t) for t in types):
            return errs + [f"{at}: expected {'/'.join(types)}"]
    if "const" in schema and (value != schema["const"] or type(value) is not type(schema["const"])):
        errs.append(f"{at}: must be {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        errs.append(f"{at}: must be one of {schema['enum']}")
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errs.append(f"{at}: does not match {schema['pattern']}")
        if len(value) < schema.get("minLength", 0):
            errs.append(f"{at}: too short")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        errs += [f"{at}: missing {k}" for k in schema.get("required", []) if k not in value]
        for k, v in value.items():
            if k in props:
                errs += schema_errors(props[k], v, root, f"{at}.{k}")
            elif isinstance(schema.get("additionalProperties"), dict):
                errs += schema_errors(schema["additionalProperties"], v, root, f"{at}.{k}")
            if "propertyNames" in schema:
                errs += schema_errors(schema["propertyNames"], k, root, f"{at}[{k!r}]")
    if isinstance(value, list):
        if "items" in schema:
            for i, v in enumerate(value):
                errs += schema_errors(schema["items"], v, root, f"{at}[{i}]")
        if schema.get("uniqueItems") and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
            errs.append(f"{at}: items are not unique")
        if "contains" in schema and not any(not schema_errors(schema["contains"], v, root) for v in value):
            errs.append(f"{at}: no item matches the required pattern")
    for sub in schema.get("allOf", []):
        errs += schema_errors(sub, value, root, at)
    if "if" in schema and not schema_errors(schema["if"], value, root, at) and "then" in schema:
        errs += schema_errors(schema["then"], value, root, at)
    if "not" in schema and not schema_errors(schema["not"], value, root, at):
        errs.append(f"{at}: matches a forbidden pattern")
    return errs


# -- running one validator ----------------------------------------------------------------------------

def _inside(out_dir: Path, rel: str) -> Path:
    p = PurePosixPath(rel)
    if p.is_absolute() or ".." in p.parts:
        raise ValueError(f"input path must stay inside out/: {rel!r}")
    return (out_dir / rel).resolve()


def _wait_unreaped(pid: int, timeout: float) -> bool:
    """Wait for `pid` to exit without reaping it. False on timeout."""
    deadline, delay = time.monotonic() + timeout, 0.02
    while time.monotonic() < deadline:
        if hasattr(os, "waitid"):
            if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                return True
        elif (procs._ps(pid, "stat") or "Z").startswith("Z"):  # macOS before 3.13: an exited child is a zombie
            return True
        time.sleep(delay)
        delay = min(delay * 2, 0.2)
    return False


def producer_paths_problem(out_dir: Path, report: Path, inputs: list[Path]) -> str | None:
    """Why a producer may not start with these paths, or None. `out_dir` must be absent or an empty
    directory that neither holds nor sits inside an input; `report` must be outside `out_dir` and must not
    be, or lie inside, an input."""
    out_dir, report = out_dir.resolve(), report.resolve()
    if out_dir.is_symlink() or (out_dir.exists() and not out_dir.is_dir()):
        return f"output folder {out_dir} is not a directory"
    if out_dir.is_dir() and any(out_dir.iterdir()):
        return f"output folder {out_dir} is not empty"
    if report.is_relative_to(out_dir):
        return f"report {report} is inside the output folder"
    for inp in (i.resolve() for i in inputs):
        if out_dir.is_relative_to(inp) or inp.is_relative_to(out_dir):
            return f"output folder {out_dir} overlaps input {inp}"
        if report.is_relative_to(inp):
            return f"report {report} is an input or inside one"
    return None


def _fresh_out_dir(scratch: Path, name: str) -> Path:
    """A new output path per invocation, so a retry never reuses an earlier run's folder."""
    scratch.mkdir(parents=True, exist_ok=True)
    return scratch / f"{name}.{uuid.uuid4().hex}"


def _tectonic_cache(contract: Contract) -> tuple[str | None, str | None]:
    """(cache path, problem). The cache is supplied by the runner, never fetched here."""
    cache = contract.tectonic_cache
    if not cache:
        return None, f"no Tectonic cache configured; set {TECTONIC_CACHE_ENV} to a pre-provisioned cache"
    path = Path(cache)
    if not path.is_absolute() or not path.is_dir() or not os.access(path, os.W_OK | os.X_OK):
        return None, f"Tectonic cache {cache} is not an absolute, writable directory"
    return str(path), None


def run_check(contract: Contract, check: Check, out_dir: Path, reports: Path, scratch: Path) -> CheckResult:
    res = CheckResult(check.name, check.mode, "error")
    entry = contract.entries.get(check.name)
    if entry is None or not entry["implemented"]:
        res.problems.append("not in the manifest" if entry is None else "not implemented; refused to run")
        return res
    report = reports / f"{check.name}.json"
    report.unlink(missing_ok=True)
    produced = _fresh_out_dir(scratch, check.name) if "{out_dir}" in entry["command"] else None
    try:
        inputs = {f"{{{k}}}": _inside(out_dir, v) for k, v in check.inputs.items()}
    except ValueError as e:
        res.problems.append(str(e))
        return res
    values = {"{report}": str(report.resolve()), **{k: str(v) for k, v in inputs.items()}}
    if produced is not None:
        values["{out_dir}"] = str(produced.resolve())
        problem = producer_paths_problem(produced, report, list(inputs.values()))
        if problem:
            res.problems.append(f"refused before running: {problem}")
            return res
    argv = [values.get(a, a) for a in entry["command"]]
    if any(re.fullmatch(r"\{[a-z_]+\}", a) for a in argv):
        res.problems.append(f"unbound placeholder in {argv}")
        return res
    env = None
    if entry["command"][1] == "render":
        cache, problem = _tectonic_cache(contract)
        if problem:
            res.verdict = "blocked"
            res.problems.append(problem)
            return res
        env = {**os.environ, "TECTONIC_CACHE_DIR": cache}
    try:
        p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, env=env)
    except OSError as e:
        res.problems.append(f"could not run: {e}")
        return res
    timed_out = not _wait_unreaped(p.pid, entry["timeout_seconds"])
    # The unreaped leader pins its process group, so this reaches background children and nothing else.
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    res.exit_code = p.wait()
    if timed_out:
        res.exit_code = None
        res.problems.append(f"timed out after {entry['timeout_seconds']}s")
        return res
    try:
        data = json.loads(report.read_text())
    except FileNotFoundError:
        res.problems.append("no report written")
        return res
    except ValueError as e:
        res.problems.append(f"malformed report: {e}")
        return res
    errors = schema_errors(contract.report_schema, data)
    if errors:
        res.problems += [f"report schema: {e}" for e in errors[:10]]
        return res
    res.status = data["status"]
    expected = contract.exit_codes.get(str(res.exit_code))
    if expected is None:
        res.problems.append(f"unknown exit code {res.exit_code}")
    elif data["status"] != expected or data["operation"] != check.name:
        res.problems.append(f"report {data['operation']}/{data['status']} does not match {check.name} "
                            f"exit {res.exit_code} ({expected})")
    else:
        res.verdict = STATUS_VERDICT[expected]
    # Only a pass is read. An exit 4 output is never trusted, even if it exists and looks complete.
    if produced is not None and res.verdict == "accept":
        _collect_output(produced, reports / "outputs" / check.name, res)
    return res


def _collect_output(produced: Path, dest: Path, res: CheckResult) -> None:
    """Copy a passing producer's folder (mode 0700 as published) into the reports tree."""
    try:
        if produced.is_symlink() or not produced.is_dir():
            raise artifacts.UnsafeArtifact("reported pass but published no output folder")
        artifacts.manifest_for(produced)  # regular files and directories only
        shutil.copytree(produced, dest, symlinks=True)
    except (OSError, shutil.Error, artifacts.UnsafeArtifact) as e:
        shutil.rmtree(dest, ignore_errors=True)
        res.verdict = "error"
        res.problems.append(f"output folder unusable: {e}")


def evaluate(contract: Contract, out_dir: Path, reports: Path, scratch: Path) -> tuple[str, list[CheckResult]]:
    """Run the checks in order. Producers and deliverable gates stop at their first non-pass;
    advisory gates are recorded and never block. Returns (outcome, results)."""
    reports.mkdir(parents=True, exist_ok=True)
    results: list[CheckResult] = []
    gate_passed = False
    for check in contract.checks:
        r = run_check(contract, check, out_dir, reports, scratch)
        results.append(r)
        if check.mode == "advisory":
            continue
        if r.verdict != "accept":
            return r.verdict, results
        gate_passed = gate_passed or check.mode == "deliverable"
    return ("completed" if gate_passed else "no_gate"), results


# -- acceptance ---------------------------------------------------------------------------------------

def accept(store, home, run_id: str, attempt_id: str, fence: int, workdir: Path, spec: JobSpec,
           contract: Contract, guard: dict | None = None) -> Verdict:
    """Decide and publish (fenced). Raises artifacts.StaleFence if the attempt is no longer current;
    nothing is published then. Ending the attempt is the caller's job.

    `guard` is the baseline guard manifest recorded at staging; pass it from storage the worker cannot
    write. Validators and the publish run on a private snapshot of out/, never on the live stage."""
    _require_current(store, run_id, attempt_id, fence)
    before = guard if guard is not None else json.loads((workdir / GUARD_FILE).read_text())
    private = home.tmp / f"accept-{attempt_id}-{uuid.uuid4().hex[:8]}"
    try:
        _snapshot(workdir / "out", private / "out")
        if guard_manifest(workdir, spec) != before:
            return _publish(store, home, run_id, attempt_id, fence, private, "workspace_violation", [],
                            ["files outside out/ changed"])
        missing = [o for o in spec.outputs if not (private / "out" / o).exists()]
        if missing:
            return _publish(store, home, run_id, attempt_id, fence, private, "invalid_output", [],
                            [f"missing output: {m}" for m in missing])
        outcome, results = evaluate(contract, private / "out", private / "reports", private / "produced")
        problems = [f"{r.name}: {p}" for r in results for p in r.problems]
        return _publish(store, home, run_id, attempt_id, fence, private, outcome, results, problems)
    finally:  # reports stay available as the published `validation` artifact
        shutil.rmtree(private, ignore_errors=True)


def _snapshot(src: Path, dst: Path) -> None:
    """Copy out/ to a private place. Refuses a symlinked or non-directory root, symlinks, FIFOs and
    devices, and content that changes during the copy. Every failure is an UnsafeArtifact."""
    try:
        if src.is_symlink() or (src.exists() and not src.is_dir()):
            raise artifacts.UnsafeArtifact("out/ is not a real directory")
        if not src.exists():
            dst.mkdir(parents=True)
            return
        before = artifacts.manifest_for(src)
        shutil.copytree(src, dst, symlinks=True)
        if artifacts.manifest_for(dst) != before:
            raise artifacts.UnsafeArtifact("out/ changed while being copied")
    except (OSError, shutil.Error) as e:
        raise artifacts.UnsafeArtifact(f"could not snapshot out/: {e}") from e


def _require_current(store, run_id: str, attempt_id: str, fence: int) -> None:
    with store.read() as c:
        a = c.execute("SELECT fence, phase FROM attempts WHERE id=?", (attempt_id,)).fetchone()
        r = c.execute("SELECT current_fence FROM runs WHERE id=?", (run_id,)).fetchone()
    if a is None or r is None or a["phase"] == "ended" or a["fence"] != fence or r["current_fence"] != fence:
        raise artifacts.StaleFence(f"attempt {attempt_id} may not publish to run {run_id}")


def _publish(store, home, run_id, attempt_id, fence, workdir: Path, outcome: str, results, problems) -> Verdict:
    out, reports = workdir / "out", workdir / "reports"
    kind = "complete" if outcome == "completed" else "rejected"
    reports.mkdir(exist_ok=True)
    (reports / "verdict.json").write_text(json.dumps(
        {"outcome": outcome, "results": [asdict(r) for r in results], "problems": problems}, indent=1))
    artifacts.publish(store, home, run_id, attempt_id, reports, "validation", fence=fence)
    has_files = out.exists() and any(p.is_file() for p in out.rglob("*"))
    sha = artifacts.publish(store, home, run_id, attempt_id, out, kind, fence=fence) if has_files else None
    if sha is None and kind == "complete":
        outcome, kind = "invalid_output", None
    return Verdict(outcome, RUN_STATUS[outcome], kind if sha else None, sha, results, problems)
