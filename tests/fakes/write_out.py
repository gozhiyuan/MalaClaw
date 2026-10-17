"""Fake worker: writes out/result.txt (and optional extra files) then exits."""
import os
import sys
import time
from pathlib import Path

Path("out").mkdir(exist_ok=True)
delay = float(os.environ.get("FAKE_DELAY", "0"))
Path("out/draft.txt").write_text("partial")
time.sleep(delay)
Path("out/result.txt").write_text(os.environ.get("FAKE_CONTENT", "ok:" + sys.argv[-1]))
if os.environ.get("FAKE_TAMPER"):
    os.chmod("brief.md", 0o644)
    Path("brief.md").write_text("tampered")
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
