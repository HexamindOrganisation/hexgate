"""The composed-format example the policy assistant's prompt and the
policy-store page both show: one set of files, in the format the store parses."""

from __future__ import annotations

from pathlib import Path

import pytest

from hexgate.security.analyzer import analyze_policy
from hexgate.security.compose import parse_entry, resolve_file, resolve_text
from hexgate.security.modules import LinkError
from tests.docs.test_docs_coverage import YAML_BLOCK

REPO = Path(__file__).resolve().parents[2]
PROMPT = REPO / "platform" / "assistant" / "hexgate_assistant" / "prompt.md"
PAGE = REPO / "docs" / "policy" / "policy-store.mdx"


def _example(path: Path) -> dict[str, str]:
    """The example's files by name: each yaml block opens with `# <name>`."""
    files = {}
    for block in YAML_BLOCK.findall(path.read_text(encoding="utf-8")):
        first, _, _ = block.partition("\n")
        assert first.startswith("# "), f"{path.name}: a block without its file name"
        files[first.removeprefix("# ")] = block
    return files


def test_policy_store_example_happy_path(tmp_path):
    example = _example(PAGE)

    assert _example(PROMPT) == example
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


GATE_RULE = ("Tools:", "Boundaries:", "Leave admission, reach and skill entries")


def test_when_the_prompt_states_the_rule_then_the_page_states_it_word_for_word():
    def paragraphs(path: Path) -> list[str]:
        lines = path.read_text(encoding="utf-8").splitlines()
        return [line for line in lines if line.startswith(GATE_RULE)]

    page = paragraphs(PAGE)

    assert len(page) == len(GATE_RULE)
    assert paragraphs(PROMPT) == page
