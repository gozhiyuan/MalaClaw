"""Claude Code CLI adapter (qualified against 2.1.302). Flags are claims until `malaclaw qualify --live`."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

from .base import UsageReport, canonical_sha

ADAPTER_VERSION = "1"
TOOLS = "Read,Glob,Grep,Write,Edit"
ARG_TEMPLATE = [
    "--output-format", "stream-json", "--verbose",
    "--safe-mode", "--restricted", "--strict-mcp-config",
    "--tools", TOOLS,
    "--allowedTools", "Read", "Glob", "Grep", "Write(out/**)", "Edit(out/**)",
    "--permission-mode", "dontAsk",
]

QUOTA_RE = re.compile(r"rate.?limit|quota|usage limit|overloaded|\b429\b|\b529\b", re.I)
AUTH_RE = re.compile(r"auth|log ?in\b|/login|unauthori[sz]ed|invalid api key|\b401\b|\b403\b", re.I)


class ClaudeCodeAdapter:
    id = "claude_code"
    requires_qualification = True

    def __init__(self, executable: str = "claude", model: str | None = None):
        self.executable = executable
        self.model = model

    def _guard(self) -> str | None:
        found = shutil.which(self.executable)
        if found and os.environ.get("MALACLAW_FORBID_REAL_CLAUDE") and os.path.basename(found) == "claude":
            raise RuntimeError(f"refusing to use the real claude executable ({found}) while "
                               "MALACLAW_FORBID_REAL_CLAUDE is set (tests must use a fake)")
        return found

    def resolved_path(self) -> str | None:
        found = self._guard()
        return os.path.realpath(found) if found else None

    def executable_identity(self) -> dict:
        path = self.resolved_path()
        if path is None:
            return {"path": None, "sha256": None, "version": None}
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        try:
            v = subprocess.run([self.executable, "--version"], capture_output=True, text=True, timeout=30)
            version = v.stdout.strip() or None
        except (OSError, subprocess.TimeoutExpired):
            version = None
        return {"path": path, "sha256": h.hexdigest(), "version": version}

    def config_sha(self) -> str:
        from .. import qualify
        from . import claude_code as mod  # read the module-level template at call time

        return canonical_sha({"identity": self.executable_identity(), "template": mod.ARG_TEMPLATE,
                              "adapter_version": ADAPTER_VERSION, "model": self.model,
                              "qualification_policy": qualify.POLICY_VERSION})

    def build_command(self, workdir: Path, prompt: str, model: str | None) -> list[str]:
        from . import claude_code as mod

        self._guard()
        cmd = [self.executable, "-p", prompt, *mod.ARG_TEMPLATE]
        model = model or self.model
        if model:
            cmd += ["--model", model]
        return cmd

    @staticmethod
    def read_events(events_path: Path) -> list[dict]:
        try:
            lines = events_path.read_text(errors="replace").splitlines()
        except FileNotFoundError:
            return []
        out = []
        for line in lines:
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue  # a truncated or garbled line carries no trustworthy usage
            if isinstance(obj, dict):
                out.append(obj)
        return out

    def parse_events(self, events_path: Path) -> UsageReport:
        evs = self.read_events(events_path)
        session_id = None
        per_message: dict[str, dict] = {}
        result = None
        for e in evs:
            session_id = e.get("session_id") or session_id
            if e.get("type") == "assistant":
                msg = e.get("message")
                if isinstance(msg, dict) and msg.get("usage"):
                    per_message[msg.get("id") or str(len(per_message))] = msg["usage"]
            elif e.get("type") == "result":
                result = e
        if result is not None:
            u = result.get("usage")
            # Known only when the provider reported the counters we account for; never infer zero.
            complete = isinstance(u, dict) and all(isinstance(u.get(k), int) for k in ("input_tokens", "output_tokens"))
            u = u if isinstance(u, dict) else {}
            if not complete:
                tot = {k: sum(m.get(k, 0) for m in per_message.values()) for k in
                       ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")}
                u = {k: u.get(k, tot[k]) for k in tot}
            return UsageReport(
                known=complete, turns=result.get("num_turns"), input_tokens=u.get("input_tokens", 0),
                output_tokens=u.get("output_tokens", 0), cache_read_tokens=u.get("cache_read_input_tokens", 0),
                cache_write_tokens=u.get("cache_creation_input_tokens", 0), session_id=session_id,
                is_error=bool(result.get("is_error")),
                error_text=str(result.get("result", "")) if result.get("is_error") else "")
        tot = {k: sum(u.get(k, 0) for u in per_message.values()) for k in
               ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")}
        return UsageReport(known=False, turns=None, input_tokens=tot["input_tokens"],
                           output_tokens=tot["output_tokens"], cache_read_tokens=tot["cache_read_input_tokens"],
                           cache_write_tokens=tot["cache_creation_input_tokens"], session_id=session_id)

    def classify_failure(self, report: UsageReport, stderr: str, returncode: int) -> tuple[str, str]:
        text = f"{report.error_text}\n{stderr}"
        if QUOTA_RE.search(text):
            return ("blocked", "provider_quota")
        if AUTH_RE.search(text):
            return ("blocked", "provider_auth")
        return ("failed", "worker_error")

    @classmethod
    def init_event(cls, events_path: Path) -> dict | None:
        for e in cls.read_events(events_path):
            if e.get("type") == "system" and e.get("subtype") == "init":
                return e
        return None
