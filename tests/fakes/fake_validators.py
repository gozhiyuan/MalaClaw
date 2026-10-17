from malaclaw.jobs import Validation


def needs_ok(out_dir):
    text = (out_dir / "result.txt").read_text() if (out_dir / "result.txt").exists() else ""
    return Validation(ok=text.startswith("ok"), problems=[] if text.startswith("ok") else ["result not ok"])
