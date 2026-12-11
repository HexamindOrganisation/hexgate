"""Tests for ``--attributes-schema`` on ``hexgate register`` and ``hexgate serve``.

``serve`` auto-registers, so a contract given to ``register`` alone would be
replaced by a contract-less version on the next ``serve``. These tests pin that
both commands thread the flag into the manifest and post the same one.
"""

from __future__ import annotations

import argparse
import importlib
from typing import Any, Literal

import pytest
from pydantic import BaseModel
from rich.console import Console

from hexgate.cli import _build_parser, _common, serve
from hexgate.cli._common import (
    build_runtime_from_local_agent,
    load_attributes_schema,
)
from hexgate.cli.register import register as register_mod
from hexgate.cloud.client import HexgateError
from hexgate.manifest.models import AgentManifest, AttributesSchema

# ``hexgate.cli.register.main`` is shadowed by the package's re-exported ``main``.
main_mod = importlib.import_module("hexgate.cli.register.main")

SCHEMA_SPEC = f"{__name__}:CallerAttributes"
BAD_SCHEMA_SPEC = f"{__name__}:BadAttributes"
EXPECTED_KEYS = {"department", "clearance_level"}
SERVE_RUNTIME = object()
UNRESOLVABLE_SCHEMA_SPECS = {
    "no_colon": "CallerAttributes",
    "missing_module": "hexgate_no_such_module:CallerAttributes",
    "missing_attr": f"{__name__}:NoSuchAttributes",
}


class CallerAttributes(BaseModel):
    department: Literal["finance", "hr"]
    clearance_level: int


class BadAttributes(BaseModel):
    scores: list[int]


def _graph(name: str) -> Any:
    from langgraph.graph import END, START, StateGraph

    builder = StateGraph(dict)
    builder.add_node("noop", lambda state: state)
    builder.add_edge(START, "noop")
    builder.add_edge("noop", END)
    return builder.compile(name=name)


def _hg(name: str) -> Any:
    """A HexgateAgent with no attributes stamp: the code that can't change."""
    from hexgate.agents.factory import HexgateAgent

    return HexgateAgent(
        graph=_graph(name),
        model="m",
        tools=[],
        system_prompt=None,
        name=name,
    )


def _ns(**overrides: Any) -> argparse.Namespace:
    fields: dict[str, Any] = {
        "agent": "x:y",
        "description": None,
        "tools": None,
        "model": None,
        "system_prompt": None,
        "register_subagents": False,
        "force": False,
    }
    fields.update(overrides)
    return argparse.Namespace(**fields)


@pytest.fixture()
def _register_calls(monkeypatch: pytest.MonkeyPatch) -> dict[str, dict[str, Any]]:
    """Stub bootstrap, the agent load and both register paths; record kwargs."""
    from hexgate import bootstrap as boot

    calls: dict[str, dict[str, Any]] = {}
    monkeypatch.setattr(boot, "bootstrap", lambda: None)
    monkeypatch.setattr(main_mod, "_load_agent", lambda spec: object())
    monkeypatch.setattr(
        main_mod, "register_agent", lambda *a, **k: calls.__setitem__("single", k)
    )
    monkeypatch.setattr(
        main_mod, "register_tree", lambda *a, **k: calls.__setitem__("tree", k)
    )
    return calls


def test_register_flag_threads_schema_to_register_agent(
    _register_calls: dict[str, dict[str, Any]],
) -> None:
    assert main_mod.main(_ns(attributes_schema=SCHEMA_SPEC)) == 0

    schema = _register_calls["single"]["attributes_schema"]
    assert isinstance(schema, AttributesSchema)
    assert set(schema.attributes) == EXPECTED_KEYS


def test_register_flag_threads_schema_to_register_tree(
    _register_calls: dict[str, dict[str, Any]],
) -> None:
    args = _ns(attributes_schema=SCHEMA_SPEC, register_subagents=True)
    assert main_mod.main(args) == 0

    schema = _register_calls["tree"]["attributes_schema"]
    assert isinstance(schema, AttributesSchema)
    assert set(schema.attributes) == EXPECTED_KEYS


def test_register_without_flag_passes_none(
    _register_calls: dict[str, dict[str, Any]],
) -> None:
    """A Namespace without the attribute still works and leaves the stamp in charge."""
    assert main_mod.main(_ns()) == 0
    assert _register_calls["single"]["attributes_schema"] is None


def test_register_bad_attributes_schema_exits_cleanly(
    _register_calls: dict[str, dict[str, Any]],
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main_mod.main(_ns(attributes_schema=BAD_SCHEMA_SPEC)) == 1
    assert _register_calls == {}
    assert BAD_SCHEMA_SPEC in capsys.readouterr().err


def test_serve_main_bad_attributes_schema_exits_cleanly(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """An unsupported contract exits 1 before serve registers anything.

    The message names the rejected ``list[int]``; Rich must not read it as markup.
    """
    built: list[bool] = []
    monkeypatch.setattr(serve, "bootstrap", lambda: None)
    monkeypatch.setattr(serve, "load_spec", lambda spec: object())
    monkeypatch.setattr(
        serve, "build_runtime_from_local_agent", lambda *a, **k: built.append(True)
    )
    args = argparse.Namespace(
        agent_spec="x:y",
        description=None,
        approval_mode="auto-deny",
        no_auto_register=False,
        attributes_schema=BAD_SCHEMA_SPEC,
    )

    assert serve.main(args) == 1
    assert built == []
    out = capsys.readouterr().out
    assert BAD_SCHEMA_SPEC in out
    assert "list[int]" in out


def test_serve_main_threads_attributes_schema_to_runtime(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``serve --attributes-schema`` hands the loaded contract to the runtime build."""
    built: dict[str, Any] = {}

    def fake_build(*args: Any, **kwargs: Any) -> object:
        built.update(kwargs)
        return SERVE_RUNTIME

    async def fake_run_serve(runtime: object, **kwargs: Any) -> None:
        built["served"] = runtime

    monkeypatch.setattr(serve, "bootstrap", lambda: None)
    monkeypatch.setattr(serve, "load_spec", lambda spec: object())
    monkeypatch.setattr(serve, "build_runtime_from_local_agent", fake_build)
    monkeypatch.setattr(serve, "run_serve", fake_run_serve)
    args = argparse.Namespace(
        agent_spec="x:y",
        description=None,
        approval_mode="auto-deny",
        no_auto_register=False,
        attributes_schema=SCHEMA_SPEC,
    )

    assert serve.main(args) == 0
    schema = built["attributes_schema"]
    assert isinstance(schema, AttributesSchema)
    assert set(schema.attributes) == EXPECTED_KEYS
    assert built["served"] is SERVE_RUNTIME


@pytest.mark.parametrize(
    "argv",
    [["serve", "x:y"], ["register", "--agent", "x:y"]],
    ids=["serve", "register"],
)
def test_parsers_expose_attributes_schema_flag(argv: list[str]) -> None:
    """Both commands take the flag, defaulting to None, so neither can drop it."""
    parser = _build_parser()
    assert parser.parse_args(argv).attributes_schema is None
    flagged = parser.parse_args([*argv, "--attributes-schema", SCHEMA_SPEC])
    assert flagged.attributes_schema == SCHEMA_SPEC


def test_load_attributes_schema_rejects_unsupported_type() -> None:
    with pytest.raises(HexgateError) as excinfo:
        load_attributes_schema(BAD_SCHEMA_SPEC)
    assert "--attributes-schema" in str(excinfo.value)
    assert BAD_SCHEMA_SPEC in str(excinfo.value)


@pytest.mark.parametrize(
    "spec", UNRESOLVABLE_SCHEMA_SPECS.values(), ids=UNRESOLVABLE_SCHEMA_SPECS.keys()
)
def test_load_attributes_schema_rejects_unresolvable_spec(spec: str) -> None:
    """A typo in the spec names the flag instead of raising a bare import error."""
    with pytest.raises(HexgateError) as excinfo:
        load_attributes_schema(spec)
    assert "--attributes-schema" in str(excinfo.value)
    assert spec in str(excinfo.value)


def test_serve_after_register_keeps_the_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``register --attributes-schema`` then ``serve --attributes-schema`` post the
    same manifest, so the platform's content hash matches and serve stores no new
    version. Without the flag on serve, the manifest differs."""
    from hexgate import bootstrap as boot

    agent = _hg("claims_bot")
    posted: list[AgentManifest] = []

    def fake_post(manifest: AgentManifest, *, timeout: float | None = None) -> dict:
        posted.append(manifest)
        return {"created": True, "version": len(posted)}

    monkeypatch.setattr(boot, "bootstrap", lambda: None)
    monkeypatch.setattr(main_mod, "_load_agent", lambda spec: agent)
    monkeypatch.setattr(register_mod, "post_manifest", fake_post)
    monkeypatch.setattr(
        _common, "_build_hexgate_serve_runtime", lambda *a, **k: SERVE_RUNTIME
    )
    monkeypatch.setenv("HEXGATE_API_KEY", "fty_live_test_secret")

    def serve(schema: AttributesSchema | None) -> None:
        build_runtime_from_local_agent(
            object(),
            agent_obj=agent,
            description=None,
            approval_handler=None,
            auto_register=True,
            attributes_schema=schema,
            console=Console(),
        )

    assert main_mod.main(_ns(attributes_schema=SCHEMA_SPEC)) == 0
    serve(load_attributes_schema(SCHEMA_SPEC))
    serve(None)

    registered, served, served_without_flag = (
        m.model_dump(mode="json", exclude_none=True) for m in posted
    )
    assert "attributes_schema" in registered
    assert served == registered
    assert served_without_flag != registered
