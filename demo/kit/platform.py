"""The local hexgate platform: Docker infra, API + dashboard, MCP server, audit pipeline.

API + dashboard  :8000  demo mode (/v1/demo-login signs in, no password)
MCP server       :8080  what Claude Code talks to
collector        :4318  receives the SDK's decisions; the enricher writes them to ClickHouse
assistant        127.0.0.1:8090  the policy assistant, when demo/.env names a model;
                 the API forwards /v1/assistant/* to it
Docker           Postgres :5433, Redpanda, ClickHouse :8124
"""

from __future__ import annotations

import hashlib
import os
import platform as _platform
import shutil
import subprocess
import sys
import tarfile
import io
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from kit import procs, ui
from kit.paths import (
    API,
    API_PORT,
    ASSISTANT_HEALTH,
    ASSISTANT_PORT,
    ASSISTANT_POSTGRES_HOST,
    ASSISTANT_POSTGRES_PASSWORD,
    ASSISTANT_POSTGRES_PORT,
    ASSISTANT_RESOURCE_URL,
    ASSISTANT_URL,
    COLLECTOR_PORT,
    ENV_FILE,
    MCP_PORT,
    MCP_RESOURCE_URL,
    POSTGRES_DSN,
    PUBLIC_URL,
    REPO,
    RUN,
    TOOLS,
)

SERVICES = ("api", "mcp", "collector", "enricher")
ASSISTANT_SERVICE = "assistant"
ALL_SERVICES = (*SERVICES, ASSISTANT_SERVICE)
ASSISTANT_WAIT_SECONDS = 60
API_WAIT_SECONDS = 120
TOOLS_STAMP = RUN / "services.tools"


def _tool_dirs() -> list[str]:
    """The demo/.tools folders demo/run has installed so far."""
    extra = [TOOLS / "uv", TOOLS / "node" / "bin", TOOLS / "go" / "bin", TOOLS / "opa"]
    return [str(p) for p in extra if p.exists()]


def tool_env() -> dict[str, str]:
    """PATH with the tools demo/run installed in demo/.tools first."""
    path = os.pathsep.join(_tool_dirs() + [os.environ.get("PATH", "")])
    env = {"PATH": path}
    if (TOOLS / "go").exists():
        env["GOROOT"] = str(TOOLS / "go")
    return env


def _run(cmd: list[str], cwd: Path, label: str, env: dict | None = None) -> None:
    RUN.mkdir(parents=True, exist_ok=True)
    log = RUN / "build.log"
    with ui.spinner(label), open(log, "ab") as f:
        f.write(f"\n==== {label}: {' '.join(cmd)}\n".encode())
        f.flush()
        r = subprocess.run(
            cmd,
            cwd=cwd,
            env={**os.environ, **tool_env(), **(env or {})},
            stdout=f,
            stderr=subprocess.STDOUT,
        )
    if r.returncode != 0:
        ui.fail(f"{label} failed. Last lines of {log}:")
        for line in log.read_text(errors="replace").splitlines()[-20:]:
            print("     " + line)
        raise SystemExit(1)


def read_env(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    out = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


# ------------------------------------------------------------ assistant model

# DP1: the assistant's model when demo/.env has the OpenRouter key and no HEXGATE_ASSISTANT_MODEL.
DEFAULT_ASSISTANT_MODEL = "openrouter:anthropic/claude-sonnet-5.5"
MODEL_VAR = "HEXGATE_ASSISTANT_MODEL"
OPENAI_KEY_VAR = "OPENAI_API_KEY"
OPENROUTER_KEY_VAR = "HEXGATE_ASSISTANT_OPENROUTER_KEY"
BIND_HOST_VAR = "HEXGATE_ASSISTANT_BIND_HOST"
ENABLED_VAR = "HEXGATE_ASSISTANT_ENABLED"
# Pinned so platform/api/.env can't move the token's iss/aud away from what the assistant and MCP accept.
TOKEN_URL_ENV = {
    "HEXGATE_PUBLIC_URL": PUBLIC_URL,
    "HEXGATE_ASSISTANT_RESOURCE_URL": ASSISTANT_RESOURCE_URL,
    "HEXGATE_MCP_RESOURCE_URL": MCP_RESOURCE_URL,
}
# The prefixes build_model() accepts (platform/assistant/hexgate_assistant/model.py), and the key each reads.
KEY_VAR_BY_PREFIX = {"openrouter:": OPENROUTER_KEY_VAR, "openai:": OPENAI_KEY_VAR, "openai-chat:": OPENAI_KEY_VAR}
MODEL_KEY_VARS = tuple(dict.fromkeys(KEY_VAR_BY_PREFIX.values()))
OPENROUTER_PREFIX = "openrouter:"
# The vendors PROVIDERS_BY_VENDOR routes (platform/assistant/hexgate_assistant/model.py); any other fails its start.
OPENROUTER_VENDORS = ("anthropic", "openai")
UNSET = ""  # every service reads an empty value as unset
ENABLED, DISABLED = "1", "0"


@dataclass(frozen=True)
class AssistantModel:
    """The model the assistant runs, and the one key variable it reads."""

    name: str
    key_var: str
    key: str = field(repr=False)

    def env(self) -> dict[str, str]:
        return {MODEL_VAR: self.name, self.key_var: self.key}


class AssistantModelError(ValueError):
    """demo/.env names a model the assistant can't run. Messages name variables, never values."""


def resolve_assistant_model(settings: Mapping[str, str]) -> AssistantModel | None:
    """None when nothing asks for a model; raises when what is asked for can't run."""
    name = settings.get(MODEL_VAR) or (DEFAULT_ASSISTANT_MODEL if settings.get(OPENROUTER_KEY_VAR) else None)
    if name is None:
        return None
    key_var = next((var for prefix, var in KEY_VAR_BY_PREFIX.items() if name.startswith(prefix)), None)
    if key_var is None:
        raise AssistantModelError(f"{MODEL_VAR}={name!r} is not supported: use {', '.join(KEY_VAR_BY_PREFIX)}")
    if name.startswith(OPENROUTER_PREFIX):
        _check_openrouter_vendor(name)
    key = settings.get(key_var)
    if not key:
        raise AssistantModelError(f"{MODEL_VAR}={name!r} needs {key_var} in demo/.env")
    return AssistantModel(name, key_var, key)


def _check_openrouter_vendor(name: str) -> None:
    vendor, sep, model = name.removeprefix(OPENROUTER_PREFIX).partition("/")
    if not sep or not model or vendor not in OPENROUTER_VENDORS:
        raise AssistantModelError(
            f"{MODEL_VAR}={name!r} is not supported: use {OPENROUTER_PREFIX}<vendor>/<model>, "
            f"vendor one of {', '.join(OPENROUTER_VENDORS)}"
        )


def assistant_settings() -> dict[str, str]:
    """demo/.env, with a non-empty environment variable winning, as for the apps' OpenAI key."""
    return {**read_env(ENV_FILE), **{k: v for k, v in os.environ.items() if v}}


def _assistant_model() -> AssistantModel | None:
    try:
        model = resolve_assistant_model(assistant_settings())
    except AssistantModelError as e:
        ui.warn(f"assistant off: {e}")
        return None
    if model is None:
        ui.info(f"assistant off: no {OPENROUTER_KEY_VAR} or {MODEL_VAR} in demo/.env")
    return model


# ------------------------------------------------------------ docker


def docker_ready() -> bool:
    if not shutil.which("docker"):
        return False
    return subprocess.run(["docker", "info"], capture_output=True).returncode == 0


def ensure_docker() -> None:
    if docker_ready():
        return
    if not shutil.which("docker"):
        ui.fail("Docker is not installed. Run ./demo/run, it installs it.")
        raise SystemExit(1)
    if sys.platform == "darwin":
        ui.step("starting Docker Desktop")
        subprocess.run(["open", "-a", "Docker"], capture_output=True)
    else:
        ui.warn(
            "Docker is installed but not running. Start it (sudo systemctl start docker)."
        )
    with ui.spinner("waiting for Docker"):
        for _ in range(180):
            if docker_ready():
                return
            time.sleep(1)
    ui.fail("Docker did not start.")
    raise SystemExit(1)


# ------------------------------------------------------------ builds


def _tree_stamp(rel: str) -> str:
    """Changes whenever the committed or working-tree sources under `rel` change."""
    h = hashlib.sha256()
    for args in (
        ["ls-files", "-s", rel],
        ["diff", "HEAD", "--", rel],
        ["ls-files", "-o", "--exclude-standard", rel],
    ):
        h.update(subprocess.run(["git", *args], cwd=REPO, capture_output=True).stdout)
    # Untracked files by content too, so editing one before `git add` rebuilds.
    untracked = subprocess.run(["git", "ls-files", "-o", "--exclude-standard", "-z", rel],
                               cwd=REPO, capture_output=True).stdout
    if untracked:
        h.update(subprocess.run(["git", "hash-object", "--stdin-paths"], cwd=REPO, capture_output=True,
                                input=untracked.replace(b"\0", b"\n")).stdout)
    return h.hexdigest()[:16]


def _stamp_ok(name: str, stamp: str, artifact: Path) -> bool:
    return artifact.exists() and _stamp(name) == stamp


def _set_stamp(name: str, stamp: str) -> None:
    (RUN / f"{name}.stamp").write_text(stamp)


def _stamp(name: str) -> str:
    f = RUN / f"{name}.stamp"
    return f.read_text() if f.exists() else ""


def pnpm() -> list[str]:
    if shutil.which("pnpm", path=tool_env()["PATH"]):
        return ["pnpm"]
    if shutil.which("corepack", path=tool_env()["PATH"]):
        return ["corepack", "pnpm"]
    raise SystemExit("neither pnpm nor corepack found: install pnpm (npm i -g pnpm) and run again")


def build_ui(src: Path, out: Path, label: str) -> None:
    """Build a demo app's web UI (a Vite project in `src`, writing to `out`)
    once per source change."""
    stamp = _tree_stamp(str(src.relative_to(REPO)))
    name = f"ui-{src.parent.name}"
    if _stamp_ok(name, stamp, out / "index.html"):
        return
    cmd = pnpm()
    _run([*cmd, "install", "--frozen-lockfile"], src, f"installing {label} UI packages")
    _run([*cmd, "build"], src, f"building the {label} UI")
    _set_stamp(name, stamp)


def dashboard_dist() -> Path:
    """Build the dashboard once per source change. Falls back to the last
    commit when the working tree doesn't build (someone's half-done edit)."""
    src = REPO / "platform" / "dashboard"
    stamp = _tree_stamp("platform/dashboard")
    # Each build has its own stamp: a fallback must not vouch for an old src/dist.
    for name, candidate in (("dashboard", src / "dist"), ("dashboard-head", RUN / "dashboard-head" / "dist")):
        if _stamp_ok(name, stamp, candidate / "index.html"):
            return candidate
    cmd = pnpm()
    _run(
        [*cmd, "install", "--frozen-lockfile"],
        src,
        "installing dashboard packages (first run only)",
    )
    try:
        _run([*cmd, "build"], src, "building the dashboard")
        _set_stamp("dashboard", stamp)
        return src / "dist"
    except SystemExit:
        ui.warn(
            "the working tree's dashboard doesn't build; building the last commit instead"
        )
    head = RUN / "dashboard-head"
    shutil.rmtree(head, ignore_errors=True)
    head.mkdir(parents=True)
    archive = subprocess.run(
        ["git", "archive", "HEAD", "platform/dashboard"],
        cwd=REPO,
        capture_output=True,
        check=True,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as t:
        t.extractall(head, filter="data")
    built = head / "platform" / "dashboard"
    (built / "node_modules").symlink_to(src / "node_modules")
    _run([*cmd, "build"], built, "building the dashboard (last commit)")
    final = head / "dist"
    shutil.move(str(built / "dist"), final)
    _set_stamp("dashboard-head", stamp)
    return final


def collector_binary() -> Path:
    src = REPO / "platform" / "collector"
    binary = src / "hexgate-collector"
    stamp = _tree_stamp("platform/collector")
    if not _stamp_ok("collector", stamp, binary):
        _run(
            ["go", "build", "-o", "hexgate-collector", "."],
            src,
            "building the collector (first run only)",
        )
        _set_stamp("collector", stamp)
    return binary


def python_envs() -> None:
    for rel in ("platform/api", "platform/mcp", "platform/assistant"):
        _run(
            ["uv", "sync", "--frozen", "--python", "3.13"],
            REPO / rel,
            f"Python packages for {rel}",
        )


# ------------------------------------------------------------ up / down


def is_up() -> bool:
    return procs.http_ok(f"{API}/health") and procs.running("api") is not None


def _free_port(name: str, port: int) -> bool:
    """True when `port` is free or already ours, after offering to stop whoever holds it."""
    if procs.running(name) or not procs.port_busy(port):
        return True
    owner = procs.port_owner(port)
    ui.warn(f"port {port} is taken by something else: {owner or 'unknown process'}")
    pid = owner.split(" ")[0] if owner else ""
    # Default no: without a terminal (a script, an agent) nothing is killed.
    if pid.isdigit() and ui.ask(
        f"stop it (pid {pid}) so the demo can use port {port}?", default=False
    ):
        procs.kill_tree(int(pid))
        time.sleep(1)
        return True
    return False


def _check_ports() -> None:
    for name, port in (
        ("api", API_PORT),
        ("mcp", MCP_PORT),
        ("collector", COLLECTOR_PORT),
    ):
        if not _free_port(name, port):
            raise SystemExit(f"port {port} is busy; free it and run again.")


# Neither stamp holds a secret.
API_ASSISTANT_STAMP = "api-assistant"  # the flag the running API started with: "1" or "0"
ASSISTANT_ENV_STAMP = "assistant-env"  # a hash of the running assistant's model settings
STAMP_HEX_CHARS = 16  # as _tree_stamp's digest


def _assistant_fingerprint(model: AssistantModel | None) -> str:
    """Changes with the model or its key; a truncated hash, so no key reaches demo/.run."""
    if model is None:
        return DISABLED
    pairs = "\n".join(f"{k}={v}" for k, v in sorted(model.env().items()))
    return hashlib.sha256(pairs.encode()).hexdigest()[:STAMP_HEX_CHARS]


def _tools_changed() -> bool:
    return not TOOLS_STAMP.exists() or TOOLS_STAMP.read_text() != "\n".join(_tool_dirs())


def _restart_on_new_tools() -> None:
    # A service keeps the PATH it started with: one started before demo/run
    # installed a tool (opa, which the API compiles policies with) can't see
    # it. Restart them when the installed tools changed since they started.
    if any(procs.running(s) for s in ALL_SERVICES) and _tools_changed():
        ui.step("new tools in demo/.tools: restarting the platform services")
        for s in ALL_SERVICES:
            procs.stop(s)


def _restart_on_new_assistant_env(model: AssistantModel | None) -> None:
    if procs.running(ASSISTANT_SERVICE) and _stamp(ASSISTANT_ENV_STAMP) != _assistant_fingerprint(model):
        ui.step("assistant settings changed in demo/.env: restarting the assistant")
        procs.stop(ASSISTANT_SERVICE)


def _assistant_env(model: AssistantModel) -> dict[str, str]:
    return {
        "HEXGATE_ASSISTANT_POSTGRES_HOST": ASSISTANT_POSTGRES_HOST,
        "HEXGATE_ASSISTANT_POSTGRES_PORT": str(ASSISTANT_POSTGRES_PORT),
        "HEXGATE_ASSISTANT_POSTGRES_PASSWORD": ASSISTANT_POSTGRES_PASSWORD,
        # G4: the assistant reads an empty value as unset, so the bind stays
        # 127.0.0.1 even when the shell exports one.
        BIND_HOST_VAR: UNSET,
        **model.env(),
    }


def _start_assistant(model: AssistantModel, env: dict[str, str]) -> bool:
    """Start the assistant if needed; False (with a warning) when it can't serve."""
    if not procs.running(ASSISTANT_SERVICE):
        if not _free_port(ASSISTANT_SERVICE, ASSISTANT_PORT):
            ui.warn(f"running without the assistant: port {ASSISTANT_PORT} is busy (Assistant tab hidden)")
            return False
        _set_stamp(ASSISTANT_ENV_STAMP, _assistant_fingerprint(model))
        procs.start(
            ASSISTANT_SERVICE,
            [str(REPO / "platform/assistant/.venv/bin/python"), "-m", "hexgate_assistant"],
            REPO / "platform/assistant",
            {**env, **_assistant_env(model)},
        )
    if not procs.wait_http(ASSISTANT_SERVICE, ASSISTANT_HEALTH, ASSISTANT_WAIT_SECONDS):
        procs.stop(ASSISTANT_SERVICE)
        ui.warn("running without the assistant: the dashboard's Assistant tab stays hidden")
        return False
    ui.ok(f"policy assistant  {ASSISTANT_URL}   model {model.name}")
    return True


def assistant_running() -> bool:
    return procs.running(ASSISTANT_SERVICE) is not None and procs.http_ok(ASSISTANT_HEALTH)


def _start_api(env: dict[str, str], dist: Path, flag: str) -> None:
    if procs.running("api") and _stamp(API_ASSISTANT_STAMP) != flag:
        ui.step(f"Assistant tab {'on' if flag == ENABLED else 'off'}: restarting the API")
        procs.stop("api")
    if not procs.running("api"):
        _set_stamp(API_ASSISTANT_STAMP, flag)
        procs.start(
            "api",
            [
                str(REPO / "platform/api/.venv/bin/uvicorn"),
                "hexgate_api.main:app",
                "--host",
                "127.0.0.1",
                "--port",
                str(API_PORT),
            ],
            REPO / "platform/api",
            {
                **env,
                "DATABASE_URL": POSTGRES_DSN,
                "HEXGATE_DEMO": "1",
                "HEXGATE_COOKIE_SECURE": "0",
                "HEXGATE_SEED_AGENTS": "skip",
                "HEXGATE_DASHBOARD_URL": API,
                "HEXGATE_DASHBOARD_DIST": str(dist),
                # Always explicit: a developer's platform/api/.env must not
                # turn the tab on with no assistant behind it (G3).
                ENABLED_VAR: flag,
            },
        )
    if not procs.wait_http("api", f"{API}/health", API_WAIT_SECONDS):
        raise SystemExit(1)
    ui.ok(f"API + dashboard   {API}")


def up() -> None:
    model = _assistant_model()
    _restart_on_new_tools()
    _restart_on_new_assistant_env(model)
    wanted = SERVICES if model is None else ALL_SERVICES
    flag = DISABLED if model is None else ENABLED
    if is_up() and all(procs.running(s) for s in wanted) and _stamp(API_ASSISTANT_STAMP) == flag:
        ui.ok("platform already running")
        return
    ui.step("platform")
    ensure_docker()
    _check_ports()
    python_envs()
    dist = dashboard_dist()
    collector = collector_binary()
    # G4: model keys reach only the assistant (_assistant_env puts its own back).
    env = {**tool_env(), **TOKEN_URL_ENV, **{var: UNSET for var in MODEL_KEY_VARS}}
    RUN.mkdir(parents=True, exist_ok=True)
    TOOLS_STAMP.write_text("\n".join(_tool_dirs()))

    _run(
        [
            "make",
            "-s",
            # A command-line value beats an exported one, so the login matches
            # the password the assistant is started with (G5).
            f"ASSISTANT_POSTGRES_PASSWORD={ASSISTANT_POSTGRES_PASSWORD}",
            "postgres-init",
            "assistant-db-init",
            "redpanda-topics",
            "clickhouse-migrate",
        ],
        REPO,
        "starting Postgres, Redpanda and ClickHouse",
    )
    ui.ok("Docker infra")

    # Before the API: its flag follows whether the assistant actually came up (G3).
    assistant_up = model is not None and _start_assistant(model, env)
    _start_api(env, dist, ENABLED if assistant_up else DISABLED)

    if not procs.running("mcp"):
        procs.start(
            "mcp",
            [str(REPO / "platform/mcp/.venv/bin/python"), "-m", "hexgate_mcp"],
            REPO / "platform/mcp",
            env,
        )
    if not procs.wait_http("mcp", f"http://localhost:{MCP_PORT}/health", 120):
        raise SystemExit(1)
    ui.ok(f"MCP server        http://localhost:{MCP_PORT}/mcp")

    if not procs.running("collector"):
        procs.start(
            "collector",
            [str(collector), "--config=config.yaml"],
            REPO / "platform/collector",
            env,
        )
    if not procs.running("enricher"):
        procs.start(
            "enricher",
            [
                str(REPO / "platform/api/.venv/bin/python"),
                "-m",
                "hexgate_api.jobs.enricher",
            ],
            REPO / "platform/api",
            {**env, "DATABASE_URL": POSTGRES_DSN},
        )
    if procs.wait_http("collector", f"http://localhost:{COLLECTOR_PORT}", 60):
        ui.ok(f"audit pipeline    collector :{COLLECTOR_PORT} + enricher")


def down(docker: bool = True) -> None:
    ui.step("stopping")
    for name in procs.names():
        if procs.stop(name):
            ui.ok(f"stopped {name}")
    if docker and docker_ready():
        _run(
            ["make", "-s", "postgres-stop", "redpanda-stop", "clickhouse-down"],
            REPO,
            "stopping the Docker containers (data is kept)",
        )
        ui.ok("Docker containers stopped")


def machine() -> str:
    return f"{sys.platform}/{_platform.machine()}"
