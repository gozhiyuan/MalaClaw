"""Load an Application and describe its Orca commands without executing them."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import stat
from dataclasses import dataclass
from fnmatch import fnmatchcase
from graphlib import CycleError, TopologicalSorter
from pathlib import Path, PurePosixPath

MAX_CONFIG_BYTES = 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_PARSE_DEPTH = 64
MANIFEST_FILE = "validators.json"
MANIFEST_SCHEMA = "schemas/validators-manifest.schema.json"
REPORT_SCHEMA = "schemas/validator-report.schema.json"
CONTRACT_FILES = (
    MANIFEST_FILE, MANIFEST_SCHEMA, REPORT_SCHEMA,
    "examples/blocked.json", "examples/fail.json", "examples/pass.json", "examples/producer-partial.json",
    "examples/directory-digest.json", "docs/validator-contract.md",
)


class ConfigError(ValueError):
    """The config or its validator manifest could not be loaded."""


@dataclass(frozen=True)
class ContractEntry:
    name: str
    mode: str
    inputs: dict[str, tuple[str, str]]


@dataclass(frozen=True)
class Application:
    name: str
    backend: str
    roles: dict
    jobs: dict
    artifact_paths: dict[str, list[str]]
    contracts: dict[str, list[ContractEntry]]
    validators: dict
    exit_codes: dict[str, str]


def _string(value, field):
    if not isinstance(value, str) or not value.strip() or not value.isprintable():
        raise ConfigError(f"{field} must be a nonempty string on one line")
    return value


def _mapping(value, field):
    if not isinstance(value, dict):
        raise ConfigError(f"{field} must be a mapping")
    for key in value:
        _string(key, f"{field} key")
    return value


def _fields(value, field, *allowed, deferred=()):
    mapping = _mapping(value, field)
    for key in mapping:
        if key in deferred:
            raise ConfigError(f"{field}.{key} is not supported yet")
        if key not in allowed:
            raise ConfigError(f"{field}.{key} is an unknown key")
    return mapping


def _list(value, field):
    if not isinstance(value, list):
        raise ConfigError(f"{field} must be a list")
    return value


def _names(value, field):
    return [_string(item, field) for item in _list(value, field)]


def _choice(value, field, *allowed):
    if value not in allowed:
        raise ConfigError(f"{field} must be one of {', '.join(allowed)}")
    return value


def _positive(value, field):
    if type(value) is not int or value <= 0:
        raise ConfigError(f"{field} must be a positive integer")


def _ordered(graph, field):
    for name, dependencies in graph.items():
        for dependency in dependencies:
            if dependency not in graph:
                raise ConfigError(f"{field}: {name!r} depends on unknown entry {dependency!r}")
    try:
        return list(TopologicalSorter(graph).static_order())
    except CycleError as exc:
        cycle = " -> ".join(exc.args[1])
        raise ConfigError(f"{field}: dependency cycle ({cycle})") from exc


def _read_bounded(path, label, limit):
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            raise ConfigError(f"{label} {path} must be a regular file")
        # Nonblocking open also covers replacement with a FIFO between stat and open.
        with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)), "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise ConfigError(f"{label} {path} must be a regular file")
            content = source.read(limit + 1) if info.st_size <= limit else None
        if content is None or len(content) > limit:
            raise ConfigError(f"{label} {path} exceeds the {limit}-byte limit")
        return content
    except OSError as exc:
        raise ConfigError(f"cannot read {label} {path}: {exc}") from exc


def _load_yaml(path):
    try:
        import yaml
    except ModuleNotFoundError as exc:
        raise ConfigError("YAML support requires PyYAML. Install 'malaclaw[config]'.") from exc

    class ConfigLoader(yaml.SafeLoader):
        depth = 0

        def compose_node(self, parent, index):
            event = self.peek_event()
            if isinstance(event, yaml.NodeEvent) and event.anchor is not None:
                raise ConfigError("YAML aliases are not supported")
            if self.depth >= MAX_PARSE_DEPTH:
                raise ConfigError(f"YAML exceeds the nesting depth limit of {MAX_PARSE_DEPTH}")
            self.depth += 1
            try:
                return super().compose_node(parent, index)
            finally:
                self.depth -= 1

        def construct_mapping(self, node, deep=False):
            if isinstance(node, yaml.MappingNode) and any(
                key.tag == "tag:yaml.org,2002:merge" for key, _ in node.value
            ):
                raise ConfigError(f"YAML merge keys are not supported at {node.start_mark}")
            mapping = super().construct_mapping(node, deep=deep)
            if len(mapping) != len(node.value):
                raise ConfigError(f"duplicate YAML key in mapping at {node.start_mark}")
            return mapping

    source = _read_bounded(path, "YAML", MAX_CONFIG_BYTES)
    try:
        return _mapping(yaml.load(source, Loader=ConfigLoader), "Application")
    except ConfigError:
        raise
    # Explicit tags such as !!bool or !!timestamp leak lookup and attribute errors.
    except (ValueError, LookupError, AttributeError, TypeError, OverflowError, yaml.YAMLError) as exc:
        raise ConfigError(f"cannot load YAML: {exc}") from exc


def _parse_json(source, label):
    depth = 0
    in_string = escaped = False
    for byte in source:
        char = chr(byte)
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "[{":
            depth += 1
            if depth > MAX_PARSE_DEPTH:
                raise ConfigError(f"{label} exceeds the nesting depth limit of {MAX_PARSE_DEPTH}")
        elif char in "]}" and depth:
            depth -= 1
    try:
        return _mapping(json.loads(source.decode("utf-8")), label)
    except ValueError as exc:
        raise ConfigError(f"cannot load {label}: {exc}") from exc


def _load_contract(settings, base):
    settings = _fields(settings, "validators", "directory", "revision", "sha256")
    directory = base / _string(settings.get("directory"), "validators.directory")
    revision = _string(settings.get("revision"), "validators.revision")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ConfigError("validators.revision must be a full MrMaLiang commit SHA")
    hashes = _fields(settings.get("sha256"), "validators.sha256", *CONTRACT_FILES)
    documents = {}
    for filename in CONTRACT_FILES:
        expected = hashes.get(filename)
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ConfigError(f"validators.sha256 must pin {filename} with a lowercase SHA-256 digest")
        label = f"validator contract file {filename}"
        source = _read_bounded(directory / filename, label, MAX_MANIFEST_BYTES)
        if hashlib.sha256(source).hexdigest() != expected:
            raise ConfigError(f"SHA-256 mismatch for {label}")
        if filename.endswith(".json"):
            documents[filename] = _parse_json(source, label)

    manifest = documents[MANIFEST_FILE]
    version = manifest.get("schema_version")
    if not isinstance(version, str) or not re.fullmatch(r"1\.(?:0|[1-9][0-9]*)", version):
        raise ConfigError(f"unsupported validator manifest schema_version: {version!r}")
    exit_codes = _mapping(manifest.get("exit_codes"), "manifest.exit_codes")
    if set(exit_codes) != set("01234") or len(set(_names(list(exit_codes.values()), "manifest.exit_codes"))) != 5:
        raise ConfigError("manifest.exit_codes must declare five distinct statuses for codes 0 through 4")

    entries = {}
    for entry in _list(manifest.get("validators"), "manifest.validators"):
        entry = _mapping(entry, "manifest validator")
        name = _string(entry.get("name"), "manifest validator name")
        if not re.fullmatch(r"mrmaliang\.[a-z][a-z0-9-]*", name):
            raise ConfigError(f"invalid MrMaLiang validator name: {name!r}")
        if name in entries:
            raise ConfigError(f"duplicate manifest validator {name!r}")
        command = _list(entry.get("command"), f"{name}.command")
        if len(command) < 2 or command[1] != name.removeprefix("mrmaliang."):
            raise ConfigError(f"{name}.command must begin with an executable and its declared verb")
        _string(command[0], f"{name}.command executable")
        if any(not isinstance(arg, str) or not arg or not arg.isprintable() for arg in command[1:]):
            raise ConfigError(f"{name}.command arguments must be nonempty strings on one line")
        _manifest_inputs(entry, name)
        _names(entry.get("required_tools"), f"{name}.required_tools")
        if entry.get("report_schema") != REPORT_SCHEMA:
            raise ConfigError(f"{name}.report_schema must reference the pinned {REPORT_SCHEMA}")
        _positive(entry.get("timeout_seconds"), f"{name}.timeout_seconds")
        for key, value in {"gate": entry.get("gate"), "network": entry.get("network", False),
                           "implemented": entry.get("implemented")}.items():
            if type(value) is not bool:
                raise ConfigError(f"{name}.{key} must be a boolean")
        entries[name] = entry
    return entries, exit_codes


def _manifest_inputs(entry, name):
    inputs = {}
    for item in _list(entry.get("inputs"), f"{name}.inputs"):
        item = _mapping(item, f"{name}.inputs item")
        key = _string(item.get("name"), f"{name} input name")
        if not re.fullmatch(r"[a-z][a-z0-9_]*", key) or key in ("report", "out_dir") or key in inputs:
            raise ConfigError(f"{name} has an invalid or duplicate input name {key!r}")
        inputs[key] = _choice(item.get("kind"), f"{name}.inputs.{key}.kind", "file", "directory")
    markers = {arg[1:-1] for arg in entry["command"] if re.fullmatch(r"\{[a-z][a-z0-9_]*\}", arg)}
    if markers - {"out_dir"} != set(inputs) | {"report"} or (entry.get("gate") and "out_dir" in markers):
        raise ConfigError(f"{name}.command placeholders must match its declared inputs and report")
    return inputs


def _relative_parts(value, field):
    path = PurePosixPath(value)
    if path.is_absolute() or not path.parts or ".." in path.parts:
        raise ConfigError(f"{field} must be a nonempty relative path without '..': {value!r}")
    return path.parts


def _matches_path(parts, pattern):
    # Each index is the number of path segments matched so far.
    positions = {0}
    for segment in pattern:
        if not positions:
            return False
        if segment == "**":
            positions = set(range(min(positions), len(parts) + 1))
        else:
            positions = {i + 1 for i in positions if i < len(parts) and fnmatchcase(parts[i], segment)}
    return len(parts) in positions


def _artifact_contract(artifact, patterns, validators, field):
    contract = _fields(artifact.get("contract", {}), f"{field}.contract", "producers", "validators")
    entries = {}
    after = {}
    for group in ("producers", "validators"):
        group_field = f"{field}.contract.{group}"
        for check in _list(contract.get(group, []), group_field):
            producer = group == "producers"
            extras = () if producer else ("gate", "after")
            check = _fields(check, f"{group_field} item", "name", "inputs", *extras)
            name = _string(check.get("name"), f"{group_field} name")
            if name in entries:
                raise ConfigError(f"{field}.contract contains duplicate entry {name!r}")
            mode = "producer" if producer else _choice(check.get("gate"), f"{field}.{name}.gate",
                                                         "deliverable", "advisory")
            if name not in validators:
                raise ConfigError(f"{field}: {name!r} is missing from the validator manifest")
            if producer and validators[name]["gate"]:
                raise ConfigError(f"{field}: {name!r} is a manifest gate and cannot be a producer")
            if mode == "deliverable" and not validators[name]["gate"]:
                raise ConfigError(f"{field}: deliverable gate {name!r} requires manifest gate: true")
            inputs = _contract_inputs(check, validators[name], patterns, f"{group_field}.{name}.inputs")
            entries[name] = ContractEntry(name, mode, inputs)
            after[name] = _names(check.get("after", []), f"{field}.{name}.after")

    order = _ordered(after, f"{field}.contract")
    return [entry for entry in entries.values() if entry.mode == "producer"] + [
        entries[name] for name in order if entries[name].mode != "producer"]


def _contract_inputs(check, entry, patterns, field):
    expected = {item["name"]: item["kind"] for item in entry["inputs"]}
    bindings = _fields(check.get("inputs", {}), field, *expected)
    if bindings.keys() != expected.keys():
        missing = ", ".join(sorted(expected.keys() - bindings.keys()))
        raise ConfigError(f"{field} does not bind manifest inputs: {missing}")
    inputs = {}
    for key, binding in bindings.items():
        at = f"{field}.{key}"
        binding = _fields(binding, at, "artifact", "path")
        artifact = _string(binding.get("artifact"), f"{at}.artifact")
        path = _string(binding.get("path"), f"{at}.path")
        parts = _relative_parts(path, f"{at}.path")
        if any(char in path for char in "*?["):
            raise ConfigError(f"{at}.path must be a concrete {expected[key]} path without globs")
        if artifact not in patterns:
            raise ConfigError(f"{at} refers to unknown artifact {artifact!r}")
        if not any(_matches_path(parts, pattern) for pattern in patterns[artifact]):
            raise ConfigError(f"{at}: input path {path!r} is outside the artifact paths for {artifact!r}")
        inputs[key] = (artifact, path)
    return inputs


def _file_reference(value, field, base):
    reference = _string(value, field)
    path = base / reference
    try:
        if not Path(reference).is_absolute() and path.is_file():
            return
    except OSError as exc:
        raise ConfigError(f"cannot resolve {field} {path}: {exc}") from exc
    raise ConfigError(f"{field} must name an existing file relative to the YAML file: {reference!r}")


def _job_order(jobs, roles, contracts, base):
    graph = {}
    producers = {artifact: set() for artifact in contracts}
    consumers = {}
    for name, job in jobs.items():
        field = f"jobs.{name}"
        job = _fields(job, field, "role", "brief", "inputs", "outputs", "depends_on", "limits")
        role = _string(job.get("role"), f"{field}.role")
        if role not in roles or roles[role]["kind"] != "worker":
            raise ConfigError(f"{field}.role must refer to a worker role: {role!r}")
        _file_reference(job.get("brief"), f"{field}.brief", base)
        inputs = _mapping(job.get("inputs", {}), f"{field}.inputs")
        artifact_inputs = []
        for key, value in inputs.items():
            value = _string(value, f"{field}.inputs.{key}")
            if value.startswith("artifact:"):
                artifact_inputs.append(value.removeprefix("artifact:"))
            elif value.startswith("input:"):
                _relative_parts(value.removeprefix("input:"), f"{field}.inputs.{key}")
            elif re.match(r"[A-Za-z][A-Za-z0-9_+.-]*:", value):
                # A misspelled prefix must not become a path that skips the dependency check.
                raise ConfigError(f"{field}.inputs.{key} has an unknown input prefix: {value!r}")
        consumers[name] = artifact_inputs
        outputs = _names(job.get("outputs", []), f"{field}.outputs")
        for artifact in artifact_inputs + outputs:
            if artifact not in contracts:
                raise ConfigError(f"{field} refers to unknown artifact {artifact!r}")
        for artifact in outputs:
            producers[artifact].add(name)
            available = set(outputs) | set(artifact_inputs)
            for entry in contracts[artifact]:
                for bound_artifact, _ in entry.inputs.values():
                    if bound_artifact not in available:
                        raise ConfigError(f"{field}: {entry.name!r} requires artifact:{bound_artifact} in inputs or outputs")
        if "limits" in job:
            limits = _fields(job["limits"], f"{field}.limits", "wall_seconds")
            _positive(limits.get("wall_seconds"), f"{field}.limits.wall_seconds")
        graph[name] = _names(job.get("depends_on", []), f"{field}.depends_on")
    order = _ordered(graph, "jobs")
    for artifact, jobs_producing in producers.items():
        if not jobs_producing:
            raise ConfigError(f"artifacts.{artifact} must appear in at least one job's outputs")
    for name, inputs in consumers.items():
        if not inputs:
            continue
        upstream = set()
        pending = list(graph[name])
        while pending:
            dep = pending.pop()
            if dep not in upstream:
                upstream.add(dep)
                pending.extend(graph[dep])
        for artifact in inputs:
            if upstream.isdisjoint(producers[artifact]):
                raise ConfigError(f"jobs.{name} needs a depends_on path to a job producing artifact:{artifact}")
    return order


def load(path: Path) -> Application:
    config = _fields(_load_yaml(path), "Application", "apiVersion", "kind", "metadata", "backend",
                     "validators", "roles", "artifacts", "jobs", deferred=("groups", "policies", "automations"))
    if config.get("apiVersion") != "malaclaw/v1" or config.get("kind") != "Application":
        raise ConfigError("expected apiVersion: malaclaw/v1 and kind: Application")
    metadata = _fields(config.get("metadata"), "metadata", "name", "owner", "version")
    name = _string(metadata.get("name"), "metadata.name")
    _string(metadata.get("owner"), "metadata.owner")
    version = _string(metadata.get("version"), "metadata.version")
    number = r"(?:0|[1-9][0-9]*)"
    prerelease = rf"(?:{number}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    build = r"[0-9A-Za-z-]+"
    if not re.fullmatch(rf"{number}(?:\.{number}){{2}}(?:-{prerelease}(?:\.{prerelease})*)?"
                        rf"(?:\+{build}(?:\.{build})*)?", version):
        raise ConfigError("metadata.version must use semantic versioning")
    backend = _choice(config.get("backend"), "backend", "orca", "native")
    roles = _mapping(config.get("roles"), "roles")
    for role_id, role in roles.items():
        field = f"roles.{role_id}"
        role = _fields(role, field, "kind", "template", "agent", deferred=("owns",))
        _choice(role.get("kind"), f"{field}.kind", "bot", "worker")
        _file_reference(role.get("template"), f"{field}.template", path.parent)
        agent = _fields(role.get("agent"), f"{field}.agent", "primary", "fallback", "model_class")
        _choice(agent.get("primary"), f"{field}.agent.primary", "claude", "codex")
        if "fallback" in agent:
            _choice(agent["fallback"], f"{field}.agent.fallback", "claude", "codex")
        if "model_class" in agent:
            _choice(agent["model_class"], f"{field}.agent.model_class", "strong", "light")

    validators, exit_codes = {}, {}
    if "validators" in config:
        validators, exit_codes = _load_contract(config["validators"], path.parent)
    artifacts = _mapping(config.get("artifacts", {}), "artifacts")
    artifact_paths = {}
    patterns = {}
    for key, value in artifacts.items():
        field = f"artifacts.{key}"
        artifact = _fields(value, field, "paths", "contract")
        paths = _names(artifact.get("paths"), f"{field}.paths")
        if not paths:
            raise ConfigError(f"{field}.paths must declare at least one output path")
        artifact_paths[key] = paths
        patterns[key] = [_relative_parts(output, f"{field}.paths") for output in paths]
    contracts = {key: _artifact_contract(artifact, patterns, validators, f"artifacts.{key}")
                 for key, artifact in artifacts.items()}
    jobs = _mapping(config.get("jobs"), "jobs")
    if not jobs:
        raise ConfigError("jobs must contain at least one job")
    ordered_jobs = {key: jobs[key] for key in _job_order(jobs, roles, contracts, path.parent)}
    return Application(name, backend, roles, ordered_jobs, artifact_paths, contracts, validators, exit_codes)


def plan(application: Application, *, trust_manifest: bool = False) -> list[str]:
    if application.backend != "orca":
        raise ConfigError("config plan requires backend: orca")

    orca = ["orca", "orchestration"]
    lines = [
        "# Dry run. Angle brackets mark values supplied when a run is staged.",
        "# Admit or reuse the Application run. Task --deps are informational only.",
        "# Cancel by dispatch with orca orchestration worker-stop --dispatch <dispatch>.",
        "# Resume from the newest verified snapshot in the same worktree with an explicit retry.",
    ]
    if not trust_manifest:
        lines.append("# Validator commands are omitted. Use --trust-manifest to display them.")
    lines.append(shlex.join([*orca, "run-create", "--objective", f"{application.name} <run_id>", "--json"]))
    for name, job in application.jobs.items():
        task = [*orca, "task-create", "--run", "<run>", "--task-title", name,
                "--spec-file", f"<rendered brief: {job['brief']}>"]
        if job.get("depends_on"):
            dependencies = [f"<task:{dependency}>" for dependency in job["depends_on"]]
            task.extend(["--deps", json.dumps(dependencies)])
        lines.append(shlex.join([*task, "--json"]))

    for name, job in application.jobs.items():
        lines.append("")
        if job.get("depends_on"):
            conditions = " and ".join(f"{dep} is complete and its outputs are accepted" for dep in job["depends_on"])
            lines.append(f"# Once {conditions}, the coordinator may start {name}.")
        lines.append("# Preflight: orca orchestration worker-list --terminal-state active --environment local --json")
        lines.append("# The coordinator starts the worker only when active workers are below <worker_cap>.")
        role = application.roles[job["role"]]
        agent = role["agent"]
        lines.append(f"# Stage {name} outside the worktree at $MALACLAW_HOME/stages/<run>/<attempt_id>/.")
        lines.append(f"# Render {job['brief']} with role template {role['template']}, the stage path, and out/.")
        lines.append("# Record the guard manifest before dispatch. Give the worker the absolute stage path.")
        for key, value in job.get("inputs", {}).items():
            kind, _, target = value.partition(":")
            if kind == "artifact":
                source = f"<accepted artifact:{target}>"
            elif kind == "input":
                source = f"<run inputs>/{target}"
            else:
                source = value if Path(value).is_absolute() else f"<yaml dir>/{value}"
            lines.append(f"# Stage read-only input {key} from {source}.")
        for artifact in job.get("outputs", []):
            paths = shlex.join(application.artifact_paths[artifact])
            lines.append(f"# Expected output paths for {artifact} relative to out/: {paths}")
        if "limits" in job:
            wall = job["limits"]["wall_seconds"]
            lines.append(f"# limits.wall_seconds={wall} is a soft deadline checked by the coordinator.")
        worker = [*orca, "worker-start", "--task", f"<task:{name}>", "--worktree", "<worktree>",
                  "--agent", agent["primary"]]
        if "model_class" in agent:
            worker.extend(["--model", f"<{agent['model_class']}>"])
        lines.append(shlex.join([*worker, "--json"]))
        recovery = shlex.join([*worker, "--retry-request", "<orca_request_id>", "--json"])
        lines.append(f"# If the start receipt is lost, use its Orca request ID: {recovery}")
        if "fallback" in agent:
            fallback = [*orca, "worker-start", "--task", f"<task:{name}>", "--worktree", "<worktree>",
                        "--retry-of", "<dispatch>", "--agent", agent["fallback"], "--json"]
            lines.append(f"# Explicit fallback: {shlex.join(fallback)}")
        lines.append("# After worker_done, check the dispatch, run the validators and accept the outputs.")
        lines.append("# Inspect the receipt with orca orchestration worker-show --dispatch <dispatch> --json.")
        for artifact in job.get("outputs", []):
            for contract in application.contracts[artifact]:
                entry = application.validators[contract.name]
                label = f"# After {name} worker_done: {artifact}, {contract.mode} ({contract.name})"
                if not entry["implemented"]:
                    lines.append(f"{label} [refused: not implemented]")
                    continue
                lines.append(label)
                if trust_manifest:
                    values = {"{report}": f"<reports:{name}:{artifact}>/{contract.name}.json",
                              "{out_dir}": f"<out:{name}:{artifact}>"}
                    for key, (source, path) in contract.inputs.items():
                        root = f"<out:{name}>" if source in job["outputs"] else f"<staged artifact:{name}:{source}>"
                        values[f"{{{key}}}"] = f"{root}/{path}"
                    lines.append(shlex.join([values.get(arg, arg) for arg in entry["command"]]))
    return lines
