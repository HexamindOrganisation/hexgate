"""Record the Python SDK's role union on hand-built verdict tables.

Run with the hexgate tool's interpreter (see scripts/gen-fixtures.sh):

    python scripts/record_combine.py test/data/py-combine.json

Each scenario gives a role list and, per role, the verdict a canned engine
returns. The Python SDK's resolve_role_set + combine_role_verdicts decide, and
the TypeScript tests replay the same tables against combineRoleVerdicts.
Scenarios focus on what the refund_order bundle cannot produce: approvals,
hints, and the 4096-character bound on merged reasons.
"""

from __future__ import annotations

import json
import sys
from importlib.metadata import version
from typing import Any

from hexgate.runtime.roles import resolve_role_set
from hexgate.security.decision import DecisionOutcome, Verdict, combine_role_verdicts

ALLOW = {"outcome": "allow"}


def deny(reason: str, **extra: Any) -> dict[str, Any]:
    return {"outcome": "deny", "reason": reason, **extra}


def approval(reason: str = "needs a human") -> dict[str, Any]:
    return {"outcome": "needs_approval", "reason": reason}


many = [f"role_{i}" for i in range(40)]

SCENARIOS: list[dict[str, Any]] = [
    {"name": "allow short-circuits", "roles": ["a", "b"], "table": {"a": ALLOW, "b": deny("no")}},
    {"name": "approval beats deny", "roles": ["a", "b"], "table": {"a": deny("no"), "b": approval()}},
    {"name": "allow beats approval", "roles": ["a", "b"], "table": {"a": approval(), "b": ALLOW}},
    {
        "name": "first approval is kept",
        "roles": ["a", "b"],
        "table": {"a": approval("first"), "b": approval("second")},
    },
    {"name": "no role uses default", "roles": [], "table": {"default": deny("default says no")}},
    {
        "name": "identical denials collapse",
        "roles": ["a", "b"],
        "table": {"a": deny("same", violations=["x"]), "b": deny("same", violations=["x"])},
    },
    {
        "name": "differing denials are merged",
        "roles": ["billing", "support"],
        "table": {
            "billing": deny("amount too high", violations=["args.amount <= 100"]),
            "support": deny("wrong currency", violations=["args.currency == 'USD'"]),
        },
    },
    {
        "name": "shared violations are deduplicated",
        "roles": ["a", "b"],
        "table": {
            "a": deny("a", violations=["v1"], failed_constraints=["v1"]),
            "b": deny("b", violations=["v1", "v2"], failed_constraints=["v2", "v1"]),
        },
    },
    {
        "name": "empty reasons are skipped",
        "roles": ["a", "b"],
        "table": {"a": deny(""), "b": deny("b said no")},
    },
    {
        "name": "unanimous hint is kept",
        "roles": ["a", "b"],
        "table": {
            "a": deny("a", hint={"allowed_paths": ["docs/**"]}),
            "b": deny("b", hint={"allowed_paths": ["docs/**"]}),
        },
    },
    {
        "name": "conflicting hints are dropped",
        "roles": ["a", "b"],
        "table": {
            "a": deny("a", hint={"allowed_paths": ["docs/**"]}),
            "b": deny("b", hint={"allowed_paths": ["src/**"]}),
        },
    },
    {
        "name": "hint 1 equals hint true",
        "roles": ["a", "b"],
        "table": {"a": deny("a", hint={"k": 1}), "b": deny("b", hint={"k": True})},
    },
    {
        "name": "long reasons are bounded, 32 roles kept of 40",
        "roles": many,
        "table": {r: deny(f"{r}: " + "x" * 400) for r in many},
    },
    {
        "name": "bound counts code points, not UTF-16 units",
        "roles": many,
        "table": {r: deny(f"{r} " + "\U0001f600" * 300) for r in many},
    },
    {
        "name": "a single clause longer than the bound",
        "roles": ["a", "b"],
        "table": {"a": deny("y" * 5000), "b": deny("z")},
    },
    {
        "name": "an empty role name reads as default in clauses",
        "roles": ["", "b"],
        "table": {"": deny("empty"), "b": deny("b")},
    },
]


def to_verdict(spec: dict[str, Any]) -> Verdict:
    return Verdict(
        outcome=DecisionOutcome(spec["outcome"]),
        reason=spec.get("reason", ""),
        violations=tuple(spec.get("violations", ())),
        hint=spec.get("hint"),
        failed_constraints=tuple(spec.get("failed_constraints", ())),
    )


def to_json(verdict: Verdict) -> dict[str, Any]:
    return {
        "outcome": verdict.outcome.value,
        "reason": verdict.reason,
        "violations": list(verdict.violations),
        "hint": verdict.hint,
        "failed_constraints": list(verdict.failed_constraints),
    }


def main(out_path: str) -> None:
    results = []
    for scenario in SCENARIOS:
        table = scenario["table"]
        asked: list[str | None] = []

        def evaluate(role: str | None, table: dict[str, Any] = table) -> Verdict:
            asked.append(role)
            return to_verdict(table["default" if role is None else role])

        roles = resolve_role_set(scenario["roles"])
        verdict, deciding = combine_role_verdicts(roles, evaluate)
        results.append(
            {
                **scenario,
                "resolved_roles": roles,
                "asked": asked,
                "combined": to_json(verdict),
                "deciding_role": deciding,
            }
        )
    out = {"generated_by": {"hexgate": version("hexgate")}, "scenarios": results}
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    print(f"wrote {out_path} ({len(results)} scenarios)")


if __name__ == "__main__":
    main(sys.argv[1])
