"""State home layout. Everything MalaClaw persists lives under one directory."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

DEFAULT_MAX_WORKERS = 3
DEFAULT_OBSERVE_INTERVAL = 5.0


@dataclass(frozen=True)
class Home:
    root: Path

    @property
    def db_path(self) -> Path:
        return self.root / "malaclaw.db"

    @property
    def artifacts(self) -> Path:
        return self.root / "artifacts"

    @property
    def tmp(self) -> Path:
        return self.root / "tmp"

    @property
    def attempts(self) -> Path:
        return self.root / "attempts"

    @property
    def exports(self) -> Path:
        return self.root / "exports"

    @property
    def qualification_path(self) -> Path:
        return self.root / "qualification.json"

    @property
    def tools_path(self) -> Path:
        return self.root / "tools.json"

    @property
    def config_path(self) -> Path:
        return self.root / "config.json"

    def ensure(self) -> "Home":
        for d in (self.root, self.artifacts, self.tmp, self.attempts, self.exports):
            d.mkdir(parents=True, exist_ok=True)
        return self

    def config(self) -> dict:
        try:
            return json.loads(self.config_path.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def max_workers(self) -> int:
        env = os.environ.get("MALACLAW_MAX_WORKERS")
        if env:
            return max(1, int(env))
        return max(1, int(self.config().get("max_workers", DEFAULT_MAX_WORKERS)))

    def observe_interval(self) -> float:
        """Seconds between process-table polls of a live Orca attempt (default 5)."""
        env = os.environ.get("MALACLAW_OBSERVE_INTERVAL")
        value = float(env) if env else float(self.config().get("observe_interval", DEFAULT_OBSERVE_INTERVAL))
        if value <= 0:
            raise ValueError("observe_interval must be positive")
        return value

    def replay_window(self) -> float:
        """Seconds after the first send in which a lost Orca start may be replayed with its stored request id.
        Zero (the default) means never: set it only once Orca's request retention has been proven for the
        installed version and profile."""
        env = os.environ.get("MALACLAW_ORCA_REPLAY_WINDOW")
        value = float(env) if env else float(self.config().get("orca_replay_window_seconds", 0))
        return max(0.0, value)


def get_home() -> Home:
    env = os.environ.get("MALACLAW_HOME")
    root = Path(env) if env else Path.home() / ".malaclaw"
    return Home(root.expanduser())
