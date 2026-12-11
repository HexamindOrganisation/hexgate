"""``hexgate policy validate`` and ``test`` on a composed policy.yaml.

The composed format (an entry file with a ``boundary:`` and per-agent roles that
import capability files) is the platform store's format, documented in
``docs/policy/policy-store.mdx``. The fixture is that page's example, so the CLI
and the page are checked against the same policy.
"""

from __future__ import annotations

import argparse
import importlib
import json
import shutil
from pathlib import Path

import pytest

from hexgate.cli.policy.main import (
    _is_composed,
    _main_resolve,
    _main_test,
    _main_validate,
)
from hexgate.security import PolicySetError

# The module itself: `hexgate.cli.policy.main` as an attribute path is the
# package's `main` function.
cli_main = importlib.import_module("hexgate.cli.policy.main")

needs_opa = pytest.mark.skipif(
    shutil.which("opa") is None,
    reason="opa not on PATH — install via `brew install opa` to run these tests",
)

_ENTRY = """\
version: 1

boundary:
  tools:
    read_file: {}
    refund_order:
      constraints:
        - args.amount <= 500

agents:
  support_bot:
    roles:
      support:
        import: [caps/read.yaml, caps/refund.yaml]
      viewer:
        import: [caps/read.yaml]
"""

_READ = "tools:\n  read_file:\n    mode: allow\n"
_REFUND = """\
tools:
  refund_order:
    mode: approval_required
    constraints:
      - run.tool_calls < 20
"""


@pytest.fixture
def entry(tmp_path: Path) -> Path:
    (tmp_path / "caps").mkdir()
    (tmp_path / "caps" / "read.yaml").write_text(_READ, encoding="utf-8")
    (tmp_path / "caps" / "refund.yaml").write_text(_REFUND, encoding="utf-8")
    path = tmp_path / "policy.yaml"
    path.write_text(_ENTRY, encoding="utf-8")
    return path


def _ns(**kwargs) -> argparse.Namespace:
    return argparse.Namespace(**kwargs)


def _test(entry: Path, **kwargs) -> int:
    kwargs.setdefault("args", "{}")
    return _main_test(_ns(source=str(entry), **kwargs))


# ---------------------------------------------------------------------------
# detection
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "payload",
    [
        {"boundary": {"tools": {"a": {}}}},
        {"import": ["caps.yaml#x"]},
        {"agents": {"bot": {"roles": {"support": {}}}}},
        {"agents": {"bot": {"tools": {"a": {"mode": "allow"}}}}},
    ],
)
def test_composed_markers_are_detected(payload: dict) -> None:
    assert _is_composed(payload)


@pytest.mark.parametrize(
    "payload",
    [
        # A single-file `agents:` entry is a reach rule, not an agent body.
        {"agents": {"billing-bot": {"via": ["tool"], "mode": "allow"}}},
        {"roles": {"default": {"tools": {"a": {"mode": "allow"}}}}},
        # Valid in both formats, where it means the same: read as single-file.
        {"version": 1, "tools": {"a": {"mode": "allow"}}},
    ],
)
def test_single_file_policies_are_not_composed(payload: dict) -> None:
    assert not _is_composed(payload)


# ---------------------------------------------------------------------------
# validate
# ---------------------------------------------------------------------------


def test_validate_accepts_the_policy_store_example(
    entry: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    rc = _main_validate(_ns(source=str(entry), max_severity="warning"))
    assert rc == 0
    assert "parses cleanly" in capsys.readouterr().out


def test_validate_reports_a_link_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The role imports a file that doesn't exist.
    path = tmp_path / "policy.yaml"
    path.write_text(
        "agents:\n  bot:\n    roles:\n      support:\n        import: [missing.yaml]\n",
        encoding="utf-8",
    )
    rc = _main_validate(_ns(source=str(path)))
    assert rc == 1
    assert "link error" in capsys.readouterr().err


def test_validate_reports_an_unreadable_manifest(
    entry: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    bad = tmp_path / "manifest.json"
    bad.write_text("{not json", encoding="utf-8")
    assert _main_validate(_ns(source=str(entry), manifest=str(bad))) == 1
    assert capsys.readouterr().err


def test_validate_reports_a_link_error_in_the_generic_view(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A top-level import applies to every agent, the generic one included.
    path = tmp_path / "policy.yaml"
    path.write_text("import: [missing.yaml]\nboundary:\n  tools: { a: {} }\n")
    assert _main_validate(_ns(source=str(path))) == 1
    assert "link error" in capsys.readouterr().err


def test_validate_reports_a_build_error(
    entry: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # A policy the Rego compile rejects fails validate, as for a single file.
    def reject(_payload: dict) -> None:
        raise PolicySetError("rejected")

    monkeypatch.setattr(cli_main, "compile_to_rego", reject)
    assert _main_validate(_ns(source=str(entry))) == 1
    assert "policy build (agent '*'): rejected" in capsys.readouterr().err


def test_validate_prints_a_lint_shared_by_every_agent_once(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A top-level grant reaches the generic view and bot's roles alike, so its
    # lint would otherwise print once per view.
    path = tmp_path / "policy.yaml"
    path.write_text(
        "boundary:\n  tools: { a: {} }\n"
        'tools:\n  a: { mode: allow, constraints: ["user.dept == \\"x\\""] }\n'
        "agents:\n  bot:\n    roles:\n      support: {}\n"
    )
    _main_validate(_ns(source=str(path)))
    assert capsys.readouterr().err.count("unknown-root") == 1


def test_validate_applies_the_manifest_to_the_agent_it_names(
    entry: Path, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The manifest declares read_file only, so support's refund_order is drift.
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "name": "support_bot",
                "framework": "openai",
                "tools": [
                    {
                        "name": "read_file",
                        "description": "Read a file",
                        "input_schema": {"properties": {}, "required": []},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    rc = _main_validate(
        _ns(source=str(entry), manifest=str(manifest), max_severity="error")
    )
    err = capsys.readouterr().err
    assert rc == 0  # unknown-tool is a warning
    assert "[agent support_bot]" in err and "refund_order" in err

    rc = _main_validate(
        _ns(source=str(entry), manifest=str(manifest), max_severity="warning")
    )
    assert rc == 1


# ---------------------------------------------------------------------------
# test (dry-run)
# ---------------------------------------------------------------------------


def test_viewer_reads_but_cannot_refund(
    entry: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert _test(entry, agent="support_bot", role="viewer", tool="read_file") == 0
    assert "ALLOW" in capsys.readouterr().out
    rc = _test(
        entry,
        agent="support_bot",
        role="viewer",
        tool="refund_order",
        args='{"amount": 100}',
    )
    assert rc == 1
    assert "DENY" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("amount", "run_facts", "expected", "rc"),
    [
        (500, "{}", "APPROVAL_REQUIRED", 0),  # at the boundary cap
        (501, "{}", "args.amount <= 500", 1),  # over the boundary cap
        (100, '{"tool_calls": 20}', "run.tool_calls < 20", 1),  # the grant's limit
    ],
)
def test_support_refund_follows_boundary_and_grant(
    entry: Path,
    capsys: pytest.CaptureFixture[str],
    amount: int,
    run_facts: str,
    expected: str,
    rc: int,
) -> None:
    assert (
        _test(
            entry,
            agent="support_bot",
            role="support",
            tool="refund_order",
            args=json.dumps({"amount": amount}),
            run_facts=run_facts,
        )
        == rc
    )
    assert expected in capsys.readouterr().out


def test_several_roles_take_the_most_permissive(
    entry: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    rc = _test(
        entry,
        agent="support_bot",
        roles="support,viewer",
        tool="refund_order",
        args='{"amount": 500}',
    )
    out = capsys.readouterr().out
    assert rc == 0
    assert "APPROVAL_REQUIRED" in out and "granted by: support" in out


def test_resolve_file_reports_a_link_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "policy.yaml"
    path.write_text("import: [missing.yaml]\n")
    rc = _main_resolve(_ns(dir=".", file=str(path), agent="*", role=None, output=None))
    assert rc == 1
    assert "link error" in capsys.readouterr().err


def test_test_reports_a_link_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "policy.yaml"
    path.write_text(
        "agents:\n  bot:\n    roles:\n      support:\n        import: [missing.yaml]\n"
    )
    assert _test(path, agent="bot", role="support", tool="a") == 1
    assert "link error" in capsys.readouterr().err


@needs_opa
def test_the_wasm_engine_decides_the_same(
    entry: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    common = {"agent": "support_bot", "tool": "refund_order", "engine": "wasm"}
    assert _test(entry, role="support", args='{"amount": 501}', **common) == 1
    assert "DENY" in capsys.readouterr().out
    assert _test(entry, roles="support,viewer", args='{"amount": 500}', **common) == 0
    assert "APPROVAL_REQUIRED" in capsys.readouterr().out


def test_without_agent_the_roles_are_not_found_and_the_cli_says_why(
    entry: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The roles live under support_bot; the generic "*" view has only `default`.
    rc = _test(entry, role="support", tool="read_file")
    err = capsys.readouterr().err
    assert rc == 1
    assert "--agent" in err and "support_bot" in err
    assert 'role "support" not in policy' in err
