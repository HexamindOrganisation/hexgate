"""Record the Python SDK's decisions for a fixture, as the parity oracle.

Run with the hexgate tool's interpreter (see scripts/gen-fixtures.sh):

    python scripts/record_expected.py fixtures/refund_order fixtures/keys/test.public

For every case in <dir>/cases.json it loads the bundle exactly like the SDK
(PolicyBundle.from_disk, verify_integrity, verify_signature), evaluates each
role through the WASM engine, combines the verdicts with the SDK's own
resolve_role_set + combine_role_verdicts, and writes <dir>/expected.json.

It also runs the pydantic engine (the interpreted YAML) on every case and
records whether the two Python engines agree. The TypeScript SDK runs the
same wasm, so it must match the WASM engine; a case where the Python engines
disagree must carry a "known_engine_divergence" note in cases.json.
"""

from __future__ import annotations

import base64
import dataclasses
import json
import sys
from importlib.metadata import version
from pathlib import Path
from typing import Any

import yaml

from hexgate.runtime.roles import resolve_role_set
from hexgate.security.bundle import PolicyBundle
from hexgate.security.decision import Verdict, combine_role_verdicts
from hexgate.security.policy_set import DEFAULT_ROLE_NAME, load_policy_set_from_dict


def b64url_decode(text: str) -> bytes:
    text = text.strip()
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def verdict_json(verdict: Verdict) -> dict[str, Any]:
    return {
        "outcome": verdict.outcome.value,
        "reason": verdict.reason,
        "violations": list(verdict.violations),
        "hint": verdict.hint,
        "failed_constraints": list(verdict.failed_constraints),
    }


def main(fixture_dir: str, public_key_path: str) -> None:
    directory = Path(fixture_dir)
    bundle = PolicyBundle.from_disk(directory)
    bundle.verify_integrity()
    bundle.verify_signature(b64url_decode(Path(public_key_path).read_text()))
    wasm = bundle.policy()
    policy_set = load_policy_set_from_dict(
        yaml.safe_load((directory / "policy.yaml").read_text(encoding="utf-8"))
    )

    cases = json.loads((directory / "cases.json").read_text())
    results = []
    for case in cases:
        ctx = case.get("ctx", {})
        run = case.get("run", {})
        per_role: dict[str, Any] = {}

        def evaluate(role: str | None) -> Verdict:
            key = role or DEFAULT_ROLE_NAME
            raw = wasm.decide(role=key, tool=case["tool"], args=case["args"], ctx=ctx, run=run)
            verdict = bundle.evaluate(
                role=role, tool=case["tool"], args=case["args"], attributes=ctx, run=run
            )
            per_role[key] = {"rego": dataclasses.asdict(raw), "verdict": verdict_json(verdict)}
            return verdict

        def evaluate_pydantic(role: str | None) -> Verdict:
            return policy_set.evaluate(
                role=role, tool=case["tool"], args=case["args"], attributes=ctx, run=run
            )

        roles = resolve_role_set(case["roles"])
        combined, deciding_role = combine_role_verdicts(roles, evaluate)
        py_combined, py_deciding = combine_role_verdicts(roles, evaluate_pydantic)
        agree = (
            py_combined.outcome == combined.outcome and py_deciding == deciding_role
        )
        flagged = "known_engine_divergence" in case
        if agree == flagged:
            state = "agree" if agree else "disagree"
            print(
                f"warning: {directory.name}: {case['name']!r}: the Python engines {state}"
                f" but cases.json {'flags' if flagged else 'does not flag'} a divergence",
                file=sys.stderr,
            )
        results.append(
            {
                "name": case["name"],
                "resolved_roles": list(roles),
                "per_role": per_role,
                "combined": verdict_json(combined),
                "deciding_role": deciding_role,
                "pydantic": {
                    "outcome": py_combined.outcome.value,
                    "deciding_role": py_deciding,
                    "engines_agree": agree,
                },
            }
        )

    out = {
        "generated_by": {
            "hexgate": version("hexgate"),
            "python": sys.version.split()[0],
        },
        "results": results,
    }
    (directory / "expected.json").write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    print(f"wrote {directory / 'expected.json'} ({len(results)} cases)")


if __name__ == "__main__":
    main(*sys.argv[1:3])
