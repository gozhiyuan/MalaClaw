"""Fake worker: writes one file then sleeps a long time."""
import time
from pathlib import Path

Path("out").mkdir(exist_ok=True)
Path("out/started.txt").write_text("started")
time.sleep(600)
