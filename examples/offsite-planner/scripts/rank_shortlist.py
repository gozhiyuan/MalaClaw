#!/usr/bin/env python3
"""Stage 4: enforce the hard constraints and score what survives.

This is where the workflow stops being persuadable. Ranking is arithmetic over
the frozen constraints and the independent verification results — a model can
argue for a venue, but it cannot vote, move the budget, or upgrade its own
unsupported claim into a confident one.
"""
from __future__ import annotations

import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPORTS = ROOT / "reports"


def load(path: pathlib.Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def main() -> int:
    constraints = load(REPORTS / "constraints.json", {})
    candidates = load(REPORTS / "candidates.json", {}).get("candidates", [])
    budget = constraints.get("budget_split_usd", {})

    verified: dict[str, dict] = {}
    verified_dir = REPORTS / "verified"
    if verified_dir.is_dir():
        for path in sorted(verified_dir.glob("*.json")):
            record = load(path, None)
            if isinstance(record, dict) and record.get("id"):
                verified[record["id"]] = record

    rejected, shortlist = [], []
    for candidate in candidates:
        cid = candidate.get("id")
        category = candidate.get("category", "unknown")
        cost = float(candidate.get("estimated_total_usd") or 0)
        check = verified.get(cid, {})

        # A category with no published ceiling is a configuration error, not a
        # licence to spend the whole budget. Fail closed and say so.
        if category not in budget:
            rejected.append({
                "id": cid,
                "reason": f"category \"{category}\" has no published budget ceiling",
            })
            continue
        ceiling = float(budget[category] or 0)

        # 1. Hard budget ceiling, per category. Not negotiable.
        if ceiling and cost > ceiling:
            rejected.append({
                "id": cid,
                "reason": f"projected total ${cost:,.0f} exceeds the {category} budget of ${ceiling:,.0f}",
            })
            continue
        # 2. A candidate nobody independently checked cannot be recommended.
        if not check:
            rejected.append({"id": cid, "reason": "no independent verification was recorded"})
            continue
        # 3. A claim the verifier could not substantiate is not evidence.
        contradicted = [c for c in check.get("claims", []) if c.get("status") == "contradicted"]
        if contradicted:
            rejected.append({
                "id": cid,
                "reason": "verification contradicted: " + "; ".join(
                    c.get("claim", "?") for c in contradicted
                ),
            })
            continue

        supported = [c for c in check.get("claims", []) if c.get("status") == "supported"]
        unknown = [c for c in check.get("claims", []) if c.get("status") == "unknown"]
        total_claims = len(check.get("claims", [])) or 1

        # Cheaper is better, and substantiated is much better. Unknown claims
        # are neither rewarded nor treated as disqualifying — they are surfaced.
        headroom = (ceiling - cost) / ceiling if ceiling else 0
        score = round(60 * (len(supported) / total_claims) + 40 * max(0.0, min(1.0, headroom)))

        shortlist.append({
            "id": cid,
            "name": candidate.get("name", cid),
            "category": category,
            "estimated_total_usd": cost,
            "score": score,
            "supported_claims": len(supported),
            "unverified_fields": [c.get("claim", "?") for c in unknown],
        })

    shortlist.sort(key=lambda row: (-row["score"], row["estimated_total_usd"]))
    payload = {
        "version": 1,
        "budget_split_usd": budget,
        "rejected": rejected,
        "shortlist": shortlist,
    }
    (REPORTS / "shortlist.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")

    print(f"shortlist: {len(shortlist)} candidate(s), {len(rejected)} rejected")
    for row in shortlist:
        flag = f"  ({len(row['unverified_fields'])} unverified)" if row["unverified_fields"] else ""
        print(f"  ✓ {row['id']:22s} score {row['score']:3d}  ${row['estimated_total_usd']:>8,.0f}{flag}")
    for row in rejected:
        print(f"  ✗ {row['id']:22s} {row['reason']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
