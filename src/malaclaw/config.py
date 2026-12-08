"""Load an Application and describe its Orca commands without executing them."""

from __future__ import annotations

import json
import re
import shlex
from dataclasses import dataclass
from graphlib import CycleError, TopologicalSorter
from importlib import metadata as packages
from pathlib import Path, PurePosixPath


class ConfigError(ValueError):
    """The config or its validator manifest could not be loaded."""


@dataclass(frozen=True)
class Application:
    name: str
    backend: str
    roles: dict
    jobs: dict
    contracts: dict[str, list[tuple[str, str]]]
    validators: dict


def _string(value, field):
    if not isinstance(value, str) or not value.strip() or any(c in value for c in "\0\r\n"):
        raise ConfigError(f"{field} must be a nonempty string on one line")
    return value


def _mapping(value, field):
    if not isinstance(value, dict):
        raise ConfigError(f"{field} must be a mapping")
    for key in value:
        _string(key, f"{field} key")
    return value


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


def _load_yaml(path):
    try:
        import yaml
    except ModuleNotFoundError as exc:
        raise ConfigError("YAML support requires PyYAML. Install 'malaclaw[config]'.") from exc

    class ConfigLoader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            mapping = super().construct_mapping(node, deep=deep)
            if len(mapping) != len(node.value):
                raise ConfigError(f"duplicate YAML key in mapping at {node.start_mark}")
            return mapping

    try:
        return _mapping(yaml.load(path.read_text(encoding="utf-8"), Loader=ConfigLoader), "Application")
    except (OSError, UnicodeError, yaml.YAMLError) as exc:
        raise ConfigError(f"cannot load YAML: {exc}") from exc


def _manifest_path(config_path, reference):
    package, separator, resource = reference.partition(":")
    if Path(reference).is_absolute() or not separator or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", package):
        return config_path.parent / reference

    # Read installed distribution metadata without importing the named package.
    relative = PurePosixPath(resource)
    if not relative.parts or relative.is_absolute() or ".." in relative.parts:
        raise ConfigError(f"invalid validator manifest resource {reference!r}")
    packaged = PurePosixPath(package.replace("-", "_")) / relative
    try:
        for file in packages.files(package) or ():
            if file == packaged or file == relative:
                return Path(file.locate())
    except packages.PackageNotFoundError as exc:
        raise ConfigError(f"validator manifest package {package!r} is not installed") from exc
    raise ConfigError(f"validator manifest {reference!r} is missing from the installed package")


def _load_manifest(path):
    try:
        manifest = _mapping(json.loads(path.read_text(encoding="utf-8")), "validator manifest")
    except (OSError, ValueError) as exc:
        raise ConfigError(f"cannot load validator manifest {path}: {exc}") from exc
    version = manifest.get("schema_version")
    if type(version) not in (str, int) or not re.fullmatch(r"1(?:\.\d+){0,2}", str(version)):
        raise ConfigError(f"unsupported validator manifest schema_version: {version!r}")

    entries = {}
    for entry in _list(manifest.get("validators"), "manifest.validators"):
        entry = _mapping(entry, "manifest validator")
        name = _string(entry.get("name"), "manifest validator name")
        if name in entries:
            raise ConfigError(f"duplicate manifest validator {name!r}")
        if not _names(entry.get("command"), f"{name}.command"):
            raise ConfigError(f"{name}.command must contain an executable")
        _names(entry.get("input_paths"), f"{name}.input_paths")
        _string(entry.get("report_schema"), f"{name}.report_schema")
        _positive(entry.get("timeout_seconds"), f"{name}.timeout_seconds")
        for key, value in {"gate": entry.get("gate"), "network": entry.get("network", False)}.items():
            if type(value) is not bool:
                raise ConfigError(f"{name}.{key} must be a boolean")
        entries[name] = entry
    return entries


def _artifact_contract(artifact, validators, field):
    _names(artifact.get("paths"), f"{field}.paths")
    contract = _mapping(artifact.get("contract", {}), f"{field}.contract")
    producers = _names(contract.get("producers", []), f"{field}.contract.producers")
    modes = dict.fromkeys(producers, "producer")
    if len(modes) != len(producers):
        raise ConfigError(f"{field}.contract contains a duplicate producer")

    after = {name: [] for name in producers}
    for check in _list(contract.get("validators", []), f"{field}.contract.validators"):
        check = _mapping(check, f"{field} validator")
        name = _string(check.get("name"), f"{field} validator name")
        if name in modes:
            raise ConfigError(f"{field}.contract contains duplicate entry {name!r}")
        modes[name] = _choice(check.get("gate"), f"{field}.{name}.gate", "deliverable", "advisory")
        after[name] = _names(check.get("after", []), f"{field}.{name}.after")

    for name, mode in modes.items():
        if name not in validators:
            raise ConfigError(f"{field}: {name!r} is missing from the validator manifest")
        if mode == "producer" and validators[name]["gate"]:
            raise ConfigError(f"{field}: {name!r} is a manifest gate and cannot be a producer")
        if mode == "deliverable" and not validators[name]["gate"]:
            raise ConfigError(f"{field}: deliverable gate {name!r} requires manifest gate: true")

    order = _ordered(after, f"{field}.contract")
    return [(name, "producer") for name in producers] + [
        (name, modes[name]) for name in order if modes[name] != "producer"
    ]


def _job_order(jobs, roles, artifacts):
    graph = {}
    for name, job in jobs.items():
        field = f"jobs.{name}"
        job = _mapping(job, field)
        role = _string(job.get("role"), f"{field}.role")
        if role not in roles or roles[role]["kind"] != "worker":
            raise ConfigError(f"{field}.role must refer to a worker role: {role!r}")
        _string(job.get("brief"), f"{field}.brief")
        inputs = _mapping(job.get("inputs", {}), f"{field}.inputs")
        artifact_inputs = []
        for key, value in inputs.items():
            value = _string(value, f"{field}.inputs.{key}")
            if value.startswith("artifact:"):
                artifact_inputs.append(value.removeprefix("artifact:"))
        for artifact in artifact_inputs + _names(job.get("outputs", []), f"{field}.outputs"):
            if artifact not in artifacts:
                raise ConfigError(f"{field} refers to unknown artifact {artifact!r}")
        if "limits" in job:
            limits = _mapping(job["limits"], f"{field}.limits")
            _positive(limits.get("wall_seconds"), f"{field}.limits.wall_seconds")
        graph[name] = _names(job.get("depends_on", []), f"{field}.depends_on")
    return _ordered(graph, "jobs")


def load(path: Path) -> Application:
    config = _load_yaml(path)
    if config.get("apiVersion") != "malaclaw/v1" or config.get("kind") != "Application":
        raise ConfigError("expected apiVersion: malaclaw/v1 and kind: Application")
    metadata = _mapping(config.get("metadata"), "metadata")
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
        role = _mapping(role, field)
        _choice(role.get("kind"), f"{field}.kind", "bot", "worker")
        _string(role.get("template"), f"{field}.template")
        agent = _mapping(role.get("agent"), f"{field}.agent")
        _choice(agent.get("primary"), f"{field}.agent.primary", "claude", "codex")
        if "fallback" in agent:
            _choice(agent["fallback"], f"{field}.agent.fallback", "claude", "codex")
        if "model_class" in agent:
            _choice(agent["model_class"], f"{field}.agent.model_class", "strong", "light")

    validators = {}
    if "validators" in config:
        settings = _mapping(config["validators"], "validators")
        manifest = _string(settings.get("manifest"), "validators.manifest")
        validators = _load_manifest(_manifest_path(path, manifest))
    artifacts = _mapping(config.get("artifacts", {}), "artifacts")
    contracts = {
        key: _artifact_contract(_mapping(value, f"artifacts.{key}"), validators, f"artifacts.{key}")
        for key, value in artifacts.items()
    }
    jobs = _mapping(config.get("jobs"), "jobs")
    if not jobs:
        raise ConfigError("jobs must contain at least one job")
    ordered_jobs = {key: jobs[key] for key in _job_order(jobs, roles, artifacts)}
    return Application(name, backend, roles, ordered_jobs, contracts, validators)


def plan(application: Application) -> list[str]:
    if application.backend != "orca":
        raise ConfigError("config plan requires backend: orca")

    orca = ["orca", "orchestration"]
    lines = ["# Dry run. Angle brackets mark values supplied when a run is staged."]
    lines.append(shlex.join([*orca, "run-create", "--objective", f"{application.name} <run_id>", "--json"]))
    for name, job in application.jobs.items():
        task = [*orca, "task-create", "--run", "<run>", "--task-title", name,
                "--spec-file", f"<rendered brief: {job['brief']}>"]
        if job.get("depends_on"):
            dependencies = [f"<task:{dependency}>" for dependency in job["depends_on"]]
            task.extend(["--deps", json.dumps(dependencies)])
        lines.append(shlex.join([*task, "--json"]))

    for name, job in application.jobs.items():
        agent = application.roles[job["role"]]["agent"]
        worker = [*orca, "worker-start", "--task", f"<task:{name}>", "--worktree", "<worktree>",
                  "--agent", agent["primary"]]
        if "model_class" in agent:
            worker.extend(["--model", f"<{agent['model_class']}>"])
        lines.append(shlex.join([*worker, "--json"]))
        for artifact in job.get("outputs", []):
            for validator, mode in application.contracts[artifact]:
                entry = application.validators[validator]
                invocation = list(entry["command"])
                for path in entry["input_paths"]:
                    invocation.extend(["--in", str(PurePosixPath(f"<out:{name}>") / path)])
                invocation.extend(["--json", "--out", f"<reports:{name}:{artifact}>/{validator}.json"])
                lines.extend([f"# After {name} worker_done: {artifact}, {mode} ({validator})", shlex.join(invocation)])
    return lines
