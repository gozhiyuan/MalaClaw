#!/usr/bin/env python3
"""Stage 1: freeze the request into machine-checkable constraints.

The whole point of this stage is that it runs *before* any model sees the
request. Once `reports/constraints.json` exists, no later stage can quietly
relax the budget or drop a requirement to make its own recommendation work.

Deliberately dependency-free: a tiny parser for the fixed shape of
`request.yaml` rather than a PyYAML requirement for an example whose promise is
"no setup".
"""
from __future__ import annotations

import datetime as dt
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
REPORTS = ROOT / "reports"


def parse_request(text: str) -> dict:
    """Parse the known subset of YAML this example uses."""
    request: dict = {"requirements": [], "dates": {}}
    section = None
    for raw in text.splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indented = raw.startswith((" ", "\t"))
        line = raw.strip()

        if line.startswith("- "):
            if section == "requirements":
                request["requirements"].append(line[2:].strip())
            continue

        key, _, value = line.partition(":")
        key, value = key.strip(), value.strip()
        if not indented:
            section = key
            if value:
                request[key] = value
            elif key not in request:
                request[key] = {} if key != "requirements" else []
        elif section == "dates":
            request["dates"][key] = value
    return request


def main() -> int:
    REPORTS.mkdir(parents=True, exist_ok=True)
    request = parse_request((ROOT / "request.yaml").read_text(encoding="utf-8"))

    start = dt.date.fromisoformat(request["dates"]["start"])
    end = dt.date.fromisoformat(request["dates"]["end"])
    if end < start:
        raise SystemExit("request.yaml: end date precedes start date")

    attendees = int(request["attendees"])
    total_budget = float(request["total_budget_usd"])
    nights = (end - start).days

    constraints = {
        "version": 1,
        "city": request["city"],
        "start": start.isoformat(),
        "end": end.isoformat(),
        "nights": nights,
        "attendees": attendees,
        "total_budget_usd": total_budget,
        "per_person_budget_usd": round(total_budget / attendees, 2),
        # A published split is what makes stage 4 arithmetic rather than taste.
        # Keys are the candidate *categories* verbatim, so ranking can never
        # miss a ceiling through a naming mismatch and silently use the total.
        "budget_split_usd": {
            "hotel": round(total_budget * 0.55, 2),
            "restaurant": round(total_budget * 0.25, 2),
            "activity": round(total_budget * 0.12, 2),
            "transport": round(total_budget * 0.08, 2),
        },
        "requirements": request["requirements"],
    }

    (REPORTS / "constraints.json").write_text(
        json.dumps(constraints, indent=2) + "\n", encoding="utf-8"
    )
    print(
        f"constraints: {attendees} people, {nights} nights in {constraints['city']}, "
        f"${total_budget:,.0f} total (${constraints['per_person_budget_usd']:,.2f} pp)"
    )
    for requirement in constraints["requirements"]:
        print(f"  · {requirement}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
