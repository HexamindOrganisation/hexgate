"""The policy-store page: its example files, in the format the store parses,
and the rules it states."""

from __future__ import annotations

from pathlib import Path

import pytest

from hexgate.security.analyzer import analyze_policy
from hexgate.security.compose import parse_entry, resolve_file, resolve_text
from hexgate.security.modules import LinkError
from tests.docs.test_docs_coverage import YAML_BLOCK

REPO = Path(__file__).resolve().parents[2]
PAGE = REPO / "docs" / "policy" / "policy-store.mdx"


def _example(path: Path, section: str | None = None) -> dict[str, str]:
    """The example's files by name: each yaml block opens with `# <name>`. The
    page's opening example by default, or the one under the `## <section>`
    heading."""
    text = path.read_text(encoding="utf-8")
    parts = text.split("\n## ")
    if section is None:
        text = parts[0]
    else:
        [text] = [p for p in parts if p.startswith(section + "\n")]
    files = {}
    for block in YAML_BLOCK.findall(text):
        first, _, _ = block.partition("\n")
        assert first.startswith("# "), f"{path.name}: a block without its file name"
        files[first.removeprefix("# ")] = block
    return files


def test_policy_store_example_happy_path(tmp_path):
    example = _example(PAGE)

    assert example.keys() == {"policy.yaml", "caps/read.yaml", "caps/refund.yaml"}
    for name, text in example.items():
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text(text, encoding="utf-8")
    entry = tmp_path / "policy.yaml"
    assert parse_entry(example["policy.yaml"]).agents.keys() == {"support_bot"}
    # What the page says under the example: viewer reads, support also
    # refunds after approval within the caps, and no one else calls anything.
    assert _tools(entry, "*", "default") == {}
    assert _tools(entry, "support_bot", "default") == {}
    assert _tools(entry, "support_bot", "viewer") == {"read_file": ("allow", [])}
    assert _tools(entry, "support_bot", "support") == {
        "read_file": ("allow", []),
        "refund_order": (
            "approval_required",
            ["args.amount <= 500", "(run.tool_calls < 20)"],
        ),
    }


def _verdict(policy_set, role: str, tool: str) -> str:
    """What a resolved policy set decides for ``role`` calling ``tool``."""
    return policy_set.evaluate(role=role, tool=tool, args={}).outcome.value


def test_admission_reach_and_skills_example_does_what_the_page_says(tmp_path):
    example = _example(PAGE, "Admission, reach and skills")
    assert example.keys() == {"policy.yaml"}
    entry = tmp_path / "policy.yaml"
    entry.write_text(example["policy.yaml"], encoding="utf-8")
    policy_set = resolve_file(entry, agent="support_bot").policy_set

    # support may call billing_bot as a tool but not hand off to it, may start
    # the agent, and may use triage's instructions only.
    assert _verdict(policy_set, "support", "agent.tool:billing_bot") == "allow"
    assert _verdict(policy_set, "support", "agent.handoff:billing_bot") == "deny"
    assert _verdict(policy_set, "support", "agent.run") == "allow"
    assert _verdict(policy_set, "support", "skill:triage") == "allow"
    assert _verdict(policy_set, "support", "skill.script:triage") == "deny"


@pytest.mark.parametrize(
    ("boundary", "outcome"),
    [
        ("boundary:\n  tools: { view: {} }\n", "deny"),  # not listed: blocked
        ("boundary:\n  reach: { helper: {} }\n", "allow"),  # listed: the grant stands
        ("", "allow"),  # no boundary: the grant alone
    ],
)
def test_a_boundary_is_an_allow_list_for_reach(boundary, outcome):
    text = boundary + (
        "agents:\n  bot:\n    roles:\n"
        "      a: { reach: { helper: { as: [tool], mode: allow } } }\n"
    )
    policy_set = resolve_text(text, agent="bot").policy_set
    verdict = policy_set.evaluate(role="a", tool="agent.tool:helper", args={})
    assert verdict.outcome.value == outcome


def test_a_target_kept_in_boundary_reach_stays_declared_and_refused():
    # Revoking by removing the grant but keeping the boundary line: the gate
    # stays on and the target is refused.
    text = (
        "boundary:\n  reach: { helper: {} }\n"
        "agents:\n  bot:\n    roles:\n      a: { tools: { view: { mode: allow } } }\n"
    )
    policy_set = resolve_text(text, agent="bot").policy_set
    assert policy_set.declares_reach()
    verdict = policy_set.evaluate(role="a", tool="agent.handoff:helper", args={})
    assert verdict.outcome.value == "deny"


def test_two_modes_for_one_target_need_two_scopes(tmp_path):
    # One mode in the role, the other in an imported file: both hold.
    (tmp_path / "handoff.yaml").write_text(
        "reach:\n  helper: { as: [handoff], mode: approval_required }\n"
    )
    entry = tmp_path / "policy.yaml"
    entry.write_text(
        "boundary:\n  reach: { helper: { as: [tool, handoff] } }\n"
        "agents:\n  bot:\n    roles:\n      a:\n"
        "        reach: { helper: { as: [tool], mode: allow } }\n"
        "        import: [handoff.yaml]\n"
    )
    policy_set = resolve_file(entry, agent="bot").policy_set
    assert _verdict(policy_set, "a", "agent.tool:helper") == "allow"
    assert _verdict(policy_set, "a", "agent.handoff:helper") == "needs_approval"


def test_a_second_entry_for_a_target_in_one_block_replaces_the_first():
    text = (
        "boundary:\n  reach: { helper: { as: [tool, handoff] } }\n"
        "agents:\n  bot:\n    roles:\n      a:\n        reach:\n"
        "          helper: { as: [tool], mode: allow }\n"
        "          helper: { as: [handoff], mode: approval_required }\n"
    )
    policy_set = resolve_text(text, agent="bot").policy_set
    verdict = policy_set.evaluate(role="a", tool="agent.tool:helper", args={})
    assert verdict.outcome.value == "deny"  # the tool entry is gone


def test_removing_the_last_skills_grant_with_no_boundary_turns_skill_gating_off():
    # The trap the page warns of: with no boundary, gating rests on the grants.
    roles = "      b: { tools: { view: { mode: allow } } }\n"
    granted = resolve_text(
        "agents:\n  bot:\n    roles:\n"
        "      a: { skills: { triage: { mode: allow } } }\n" + roles,
        agent="bot",
    ).policy_set
    assert granted.declares_skills()
    assert _verdict(granted, "b", "skill:triage") == "deny"
    revoked = resolve_text(
        "agents:\n  bot:\n    roles:\n      a: {}\n" + roles, agent="bot"
    ).policy_set
    # Gating off: the runtime lets every role use every skill, while a dry
    # run still reports deny.
    assert not revoked.declares_skills()
    assert _verdict(revoked, "b", "skill:triage") == "deny"


def test_boundary_admission_and_skills_take_a_deny_that_keeps_the_gate_on():
    text = (
        "boundary:\n"
        "  admission: { mode: deny }\n"
        "  skills: { triage: { mode: deny } }\n"
        "agents:\n  bot:\n    roles:\n"
        "      a: { admission: { mode: allow }, skills: { triage: { mode: allow } } }\n"
    )
    policy_set = resolve_text(text, agent="bot").policy_set
    # Refused for every role, a grant notwithstanding, and the gates stay on.
    assert _verdict(policy_set, "a", "agent.run") == "deny"
    assert _verdict(policy_set, "a", "skill:triage") == "deny"
    assert policy_set.declares_skills()
    assert policy_set.declares_admission()


def test_boundary_reach_takes_no_deny():
    with pytest.raises(LinkError, match="boundary.reach.admin.mode"):
        resolve_text("boundary:\n  reach: { admin: { mode: deny } }\n")


def _tools(entry: Path, agent: str, role: str) -> dict[str, tuple[str, list[str]]]:
    """Each tool one role's resolved policy names: its mode and constraints."""
    result = resolve_file(entry, agent=agent)
    assert not [
        lint for lint in analyze_policy(result.policy_set) if lint.severity == "error"
    ]
    policy = result.by_role[role].effective["default"]
    return {name: (rule.mode, rule.constraints) for name, rule in policy.tools.items()}


@pytest.mark.parametrize(
    "single_file",
    [
        "default_policy:\n  mode: deny\n",
        "constraints:\n  - run.tool_calls < 20\n",
        "tools:\n  delete_account:\n    mode: deny\n",
    ],
)
def test_when_a_single_file_key_is_used_then_the_store_refuses_it(single_file):
    with pytest.raises(LinkError):
        parse_entry(f"version: 1\n{single_file}")


def _outcome(policy: str, role: str, tool: str) -> str:
    policy_set = resolve_text(policy, agent="bot").policy_set
    return policy_set.evaluate(role=role, tool=tool, args={}).outcome.value


TOP_LEVEL_GRANT = """
version: 1
tools:
  read_file: { mode: allow }
  refund_order: { mode: allow }
agents:
  bot:
    roles:
      support: {}
      auditor: {}
"""

GRANT_MOVED_DOWN = """
version: 1
tools:
  read_file: { mode: allow }
agents:
  bot:
    roles:
      support:
        tools:
          refund_order: { mode: allow }
      auditor: {}
"""

ROLE_BOUNDARY = """
version: 1
tools:
  read_file: { mode: allow }
  refund_order: { mode: allow }
agents:
  bot:
    roles:
      support: {}
      auditor:
        boundary:
          tools:
            read_file: {}
"""


@pytest.mark.parametrize("policy", [GRANT_MOVED_DOWN, ROLE_BOUNDARY])
def test_when_one_role_must_lose_a_top_level_grant_then_it_loses_only_that(policy):
    assert _outcome(TOP_LEVEL_GRANT, "auditor", "refund_order") == "allow"

    assert _outcome(policy, "auditor", "refund_order") == "deny"
    assert _outcome(policy, "auditor", "read_file") == "allow"
    assert _outcome(policy, "support", "refund_order") == "allow"
    assert _outcome(policy, "support", "read_file") == "allow"


FENCED_REFUND = """
version: 1
boundary:
  tools:
    refund_order:
      mode: {mode}
      constraints:
        - args.amount {op} 1000
agents:
  bot:
    roles:
      support:
        tools:
          refund_order: {{ mode: allow }}
"""


@pytest.mark.parametrize(
    ("mode", "op", "small", "large"),
    [("deny", ">", "deny", "deny"), ("allow", "<=", "allow", "deny")],
    ids=["deny-with-constraint", "allow-with-constraint"],
)
def test_when_a_boundary_caps_a_tool_then_only_an_allow_fence_keeps_it(
    mode, op, small, large
):
    # The page: a tool listed with `mode: deny` is always denied, whatever its
    # constraints; a cap lists what stays allowed.
    policy = FENCED_REFUND.format(mode=mode, op=op)
    policy_set = resolve_text(policy, agent="bot").policy_set

    def refund(amount: int) -> str:
        return policy_set.evaluate(
            role="support", tool="refund_order", args={"amount": amount}
        ).outcome.value

    assert (refund(10), refund(5000)) == (small, large)
