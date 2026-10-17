"""State home layout. Everything MalaClaw persists lives under one directory."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

DEFAULT_MAX_WORKERS = 3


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


def get_home() -> Home:
    env = os.environ.get("MALACLAW_HOME")
    root = Path(env) if env else Path.home() / ".malaclaw"
    return Home(root.expanduser())
