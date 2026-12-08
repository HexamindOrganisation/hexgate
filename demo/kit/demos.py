"""One demo = a folder in demo/apps/ with a demo.toml. Prepare, reset, secure."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tomllib
import urllib.request
import webbrowser
from dataclasses import dataclass, field
from pathlib import Path

from kit import platform, procs, ui
from kit.api import Api, forget_agent, psql
from kit.paths import (
    API,
    APPS,
    ASSISTANT_DB,
    DEMO_USER_ID,
    ENV_FILE,
    OTLP_TRACES_URL,
    REFERENCE,
    REPO,
)
from kit.platform import read_env


@dataclass
class Demo:
    key: str
    title: str
    project: str
    agent: str
    register: str
    agent_file: str
    reference: str
    package: str  # the app's Python package: shipyard, claimdesk
    app_command: list[str]
    app_port: int
    app_url: str
    prompts: dict[str, str]
    src: Path  # demo/apps/<demo>, the app as committed in the hexgate repo
    workspace: str = ""  # where it runs and gets filmed, e.g. ~/shipyard
    ui: str = ""  # the app's web UI source (a Vite project), relative to src
    ui_build: str = ""  # where that UI builds to, relative to src; the app serves it
    film: dict | None = None  # [film] in demo.toml: how ./demo/run film films it
    env: dict[str, str] = field(default_factory=dict)  # [env] in demo.toml: extra env for the app
    # A take (reference/<start>/: agent.py + policy/) the demo starts from instead
    # of the unprotected app: its agent.py is committed as the app's start, and
    # prepare/reset register it and save its policy. For a demo that continues
    # another one (guards continues devops, secured).
    start: str = ""
    home: Path | None = None  # apps/<demo>, where its demo.toml is (src is another demo's with `app`)

    @property
    def dir(self) -> Path:
        """The app folder people see: its own git repo outside hexgate when
        `workspace` is set (so Claude sees only the app, and a diff viewer shows
        exactly what Claude changed), else the folder in the repo."""
        return Path(self.workspace).expanduser() if self.workspace else self.src

    @property
    def shown_dir(self) -> str:
        home = str(Path.home())
        d = str(self.dir)
        return "~" + d[len(home):] if d.startswith(home + "/") else d

    @property
    def ref(self) -> Path:
        return REFERENCE / self.reference

    @property
    def proc(self) -> str:
        return f"app-{self.key}"


def all_demos() -> list[Demo]:
    out = []
    for toml in sorted(APPS.glob("*/demo.toml")):
        d = tomllib.loads(toml.read_text())
        # `app = "devops"`: this demo runs another demo's app (its folder in apps/).
        src = APPS / d.pop("app") if "app" in d else toml.parent
        demo = Demo(src=src, home=toml.parent, prompts=d.pop("prompts", {}), **d)
        if demo.start and not demo.workspace:
            raise SystemExit(f"{toml}: `start` needs `workspace` (the take's agent.py is committed there)")
        out.append(demo)
    # Each demo owns its folder, project and port: a demo running another's app
    # (guards runs devops') must not share them, or each would see what the
    # other left behind (agent.py's git history, the registration, the policy).
    for attr in ("workspace", "project", "app_port"):
        seen: dict = {}
        for demo in out:
            v = getattr(demo, attr)
            if attr == "workspace" and v:
                v = str(Path(v).expanduser().resolve())
            if v and v in seen:
                raise SystemExit(f"demos {seen[v]} and {demo.key} share {attr} = {v!r}; give each its own")
            seen[v] = demo.key
    return out


def get(key: str) -> Demo:
    for d in all_demos():
        if d.key == key:
            return d
    raise SystemExit(
        f"no demo called {key!r}; demos: {', '.join(d.key for d in all_demos())}"
    )


# ------------------------------------------------------------ env files


def openai_key_set() -> bool:
    """Only whether the key is there; its value is never printed."""
    return bool(
        os.environ.get("OPENAI_API_KEY") or read_env(ENV_FILE).get("OPENAI_API_KEY")
    )


def _write_app_env(demo: Demo, project_id: str, key: str) -> None:
    openai = os.environ.get("OPENAI_API_KEY") or read_env(ENV_FILE).get("OPENAI_API_KEY", "")
    (demo.dir / ".env").write_text(
        "# Written by the demo kit (hexgate project key + the OpenAI key from demo/.env).\n"
        f"OPENAI_API_KEY={openai}\n"
        f"HEXGATE_API_KEY={key}\n"
        f"HEXGATE_API_URL={API}\n"
        f"HEXGATE_OTLP_ENDPOINT={OTLP_TRACES_URL}\n"
        f"HEXGATE_PROJECT_ID={project_id}\n"
        "OPENAI_AGENTS_DISABLE_TRACING=1\n"
        + "".join(f"{k}={v}\n" for k, v in demo.env.items())
    )


def ensure_key(demo: Demo, api: Api) -> str:
    project_id = api.ensure_project(demo.project)
    env = read_env(demo.dir / ".env")
    if env.get("HEXGATE_PROJECT_ID") == project_id and env.get("HEXGATE_API_KEY"):
        # Still valid? The collector checks the key against Postgres.
        req = urllib.request.Request(
            OTLP_TRACES_URL,
            data=b"{}",
            method="POST",
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {env['HEXGATE_API_KEY']}",
            },
        )
        valid = True
        try:
            urllib.request.urlopen(req, timeout=3)
        except Exception as exc:  # noqa: BLE001
            valid = getattr(exc, "code", None) not in (401, 403)
        if valid:
            _write_app_env(demo, project_id, env["HEXGATE_API_KEY"])
            return project_id
    _write_app_env(demo, project_id, api.mint_key(project_id, f"{demo.key}-demo"))
    ui.ok(f"new hexgate API key for project “{demo.project}” in {demo.shown_dir}/.env")
    return project_id


# ------------------------------------------------------------ workspace

_GITIGNORE = ".env\n.venv/\n__pycache__/\nuv.lock\n.claude/settings.local.json\n"
_MCP_JSON = '{\n  "mcpServers": {\n    "hexgate": { "type": "http", "url": "http://localhost:8080/mcp" }\n  }\n}\n'
_MARK = "hexgate-demo"  # file inside .git/: this folder belongs to the kit


def _git(demo: Demo, *args: str) -> subprocess.CompletedProcess:
    who = {"GIT_AUTHOR_NAME": "Acme Platform Team", "GIT_AUTHOR_EMAIL": "platform@acme.example"}
    who |= {"GIT_COMMITTER_NAME": who["GIT_AUTHOR_NAME"], "GIT_COMMITTER_EMAIL": who["GIT_AUTHOR_EMAIL"]}
    return subprocess.run(["git", *args], cwd=demo.dir, env={**os.environ, **who},
                          capture_output=True, text=True, check=True)


def _set_env_lines(path: Path, values: dict[str, str]) -> None:
    """Set `values` in a .env file, keeping its other lines."""
    if not values:
        return
    lines = path.read_text().splitlines() if path.exists() else []
    lines = [ln for ln in lines if ln.split("=", 1)[0] not in values]
    path.write_text("\n".join([*lines, *(f"{k}={v}" for k, v in values.items())]) + "\n")


def sync_workspace(demo: Demo) -> None:
    """Make demo.dir a clean copy of the app at the start of scene 1.

    The workspace is its own git repo: a reset is `git reset --hard` + `git
    clean`, which also removes anything a take added. .env and .venv are
    ignored, so they survive."""
    if demo.ui:
        platform.build_ui(demo.src / demo.ui, demo.src / demo.ui_build, demo.key)
    if not demo.workspace:
        return
    d = demo.dir
    fresh = not (d / ".git").exists()
    if fresh and d.exists() and any(d.iterdir()):
        raise SystemExit(f"{demo.shown_dir} exists and isn't the kit's; move it away or change `workspace` in demo.toml")
    if not fresh and not (d / ".git" / _MARK).exists():
        raise SystemExit(f"{demo.shown_dir} is a git repo the kit didn't create; not touching it")
    d.mkdir(parents=True, exist_ok=True)
    if fresh:
        _git(demo, "init", "-q", "-b", "main")
        (d / ".git" / _MARK).write_text("created by hexgate's demo kit (demo/run)\n")
    else:
        _git(demo, "reset", "-q", "--hard")
        _git(demo, "clean", "-fdq")
        # Start from no tracked files, so a file the source dropped goes too.
        _git(demo, "rm", "-rqf", "--ignore-unmatch", ".")
    # The app as committed in the hexgate repo; the skill symlink is copied as files.
    shutil.copytree(demo.src, d, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns(".venv", "__pycache__", ".env", "demo.toml",
                                                  "node_modules", *([demo.ui] if demo.ui else [])))
    if demo.start:
        shutil.copyfile(REFERENCE / demo.start / "agent.py", d / demo.agent_file)
    if demo.home != demo.src:
        # Another demo's app: its CLAUDE.md names that demo's URL, not this one's.
        owner = next(o for o in all_demos() if o.home == demo.src)
        notes = d / "CLAUDE.md"
        if notes.exists():
            notes.write_text(notes.read_text().replace(owner.app_url, demo.app_url))
    py = d / "pyproject.toml"
    py.write_text(py.read_text().replace('path = "../../.."', f'path = "{REPO}"'))
    (d / ".gitignore").write_text(_GITIGNORE)
    (d / ".mcp.json").write_text(_MCP_JSON)
    # The app's story for this demo (e.g. SHIPYARD_SCENARIO), also for a run
    # without the kit (`python -m shipyard.smoke`); .env is gitignored.
    _set_env_lines(d / ".env", demo.env)
    _git(demo, "add", "-A")
    if _git(demo, "status", "--porcelain").stdout.strip():
        name = demo.package.capitalize()
        _git(demo, "commit", "-q", "-m", f"{name} copilot" if fresh else f"Update {name}")
    ui.ok(f"app folder {demo.shown_dir} (its own git repo, clean)")


# ------------------------------------------------------------ app


def app_env(demo: Demo, scripted: bool) -> dict[str, str]:
    env = {f"{demo.package.upper()}_MODEL": "scripted"} if scripted else {}
    return {**platform.tool_env(), **demo.env, **env}


def start_app(demo: Demo, scripted: bool) -> None:
    procs.stop(demo.proc)
    if procs.port_busy(demo.app_port):
        owner = procs.port_owner(demo.app_port)
        raise SystemExit(f"port {demo.app_port} is taken by something else ({owner or 'unknown process'}); "
                         f"free it and run again")
    platform._run(
        ["uv", "sync", "--python", "3.13"],
        demo.dir,
        f"Python packages for the {demo.key} app",
    )
    cmd = [str(demo.dir / ".venv/bin" / demo.app_command[0]), *demo.app_command[1:]]
    procs.start(
        demo.proc,
        cmd,
        demo.dir,
        {**app_env(demo, scripted), f"{demo.package.upper()}_PORT": str(demo.app_port)},
    )
    if not procs.wait_http(demo.proc, f"{demo.app_url}/login", 60):
        raise SystemExit(1)
    ui.ok(
        f"{demo.title.split(':')[0]} app     {demo.app_url}"
        + ("   (scripted model)" if scripted else "")
    )


def app_post(demo: Demo, path: str) -> bool:
    try:
        urllib.request.urlopen(
            urllib.request.Request(f"{demo.app_url}{path}", data=b"{}", method="POST"),
            timeout=5,
        )
        return True
    except Exception:  # noqa: BLE001
        return False


# ------------------------------------------------------------ commands


def prepare(demo: Demo, open_browser: bool = True) -> None:
    platform.up()
    ui.step(f"demo: {demo.title}")
    sync_workspace(demo)
    api = Api()
    ensure_key(demo, api)

    scripted = False
    if not openai_key_set():
        ui.warn("no OPENAI_API_KEY in demo/.env")
        ui.info(
            "put it there for the real model (gpt-4o-mini), or rehearse with a scripted one"
        )
        scripted = ui.ask("start with the scripted model for now?", True)
        if not scripted:
            raise SystemExit("add OPENAI_API_KEY=... to demo/.env and run again.")
    start_app(demo, scripted)
    if demo.start:
        _register_and_put_policy(demo, REFERENCE / demo.start / "policy")

    if open_browser:
        webbrowser.open(demo.app_url)
        webbrowser.open(f"{API}/v1/demo-login")
    _next_steps(demo)


def _next_steps(demo: Demo) -> None:
    print()
    print(ui.bold("Ready to film."))
    print(
        f"  app        {demo.app_url}   (accounts in {demo.shown_dir}/users.yaml)"
    )
    print(f"  dashboard  {API}/v1/demo-login   (signs you in, no password)")
    print(f"             then pick the project “{demo.project}” in the top-left switcher (once per browser)")
    print()
    print(
        ui.bold("Scene 1")
        + f"  sign in as {demo.prompts.get('scene1_user', '')}, ask the copilot:\n  {ui.violet(demo.prompts.get('scene1', ''))}"
    )
    print()
    print(
        ui.bold("Scene 2")
        + f"  in iTerm:  cd {demo.shown_dir} && claude"
    )
    print("  then paste:")
    for line in demo.prompts.get("claude", "").splitlines():
        print("  " + ui.violet(line))
    print()
    ui.info(f"first time in {demo.shown_dir}: claude asks to use the folder's hexgate MCP server")
    ui.info(f"(.mcp.json): say yes; then /mcp → hexgate → Authenticate, tick “{demo.project}”")
    _assistant_step(demo)
    print()
    print(
        f"  between takes: {ui.bold('./demo/run reset ' + demo.key)}     skip scene 2: {ui.bold('./demo/run secure ' + demo.key)}"
    )


def _assistant_step(demo: Demo) -> None:
    """The demo's assistant scene, printed only when the assistant can play it."""
    assistant = demo.prompts.get("assistant", "")
    if not assistant:
        return
    print()
    if not platform.assistant_running():
        ui.info("assistant scene skipped: the assistant isn't running (see ./demo/run status)")
        return
    if starts_from := demo.prompts.get("assistant_starts_from"):
        print(f"first: {ui.bold(starts_from)}")
    print(
        ui.bold(f"Scene {demo.prompts.get('assistant_scene', '')}")
        + f"  dashboard → Policies → Assistant tab (project “{demo.project}”), ask:"
    )
    for line in assistant.splitlines():
        print("  " + ui.violet(line))


_ASSISTANT_CHATS_SQL = """\\connect {db}
DO $$
BEGIN
  -- The assistant creates its tables when it first starts; none yet means no chats.
  IF to_regclass('public.assistant_session') IS NOT NULL THEN
    DELETE FROM assistant_message WHERE session_id IN
      (SELECT id FROM assistant_session WHERE user_id = '{user}' AND project_id = '{project}');
    DELETE FROM assistant_session WHERE user_id = '{user}' AND project_id = '{project}';
  END IF;
END $$;
"""


def forget_assistant_chats(project_id: str) -> None:
    """Delete the demo user's assistant chats in this project (sessions and their messages)."""
    try:
        psql(_ASSISTANT_CHATS_SQL.format(db=ASSISTANT_DB, user=DEMO_USER_ID, project=project_id))
    except subprocess.CalledProcessError:
        ui.warn("assistant chats not touched: no assistant database yet")
        return
    ui.ok("assistant chats deleted")


def reset(demo: Demo) -> None:
    ui.step(f"reset {demo.key}: back to the start of scene 1")
    if demo.workspace:
        sync_workspace(demo)
    else:
        shutil.copyfile(demo.ref / "agent_original.py", demo.dir / demo.agent_file)
    ui.ok(f"{demo.agent_file} restored ({'as ' + demo.start + ' left it' if demo.start else 'unprotected'})")
    if not platform.is_up():
        ui.warn("platform not running: policy, registration, audit rows and assistant chats not touched")
        if demo.workspace and not procs.running(demo.proc):
            ui.info(f"the app isn't running: ./demo/run {demo.key} starts it")
        return
    api = Api()
    project_id = api.ensure_project(demo.project)
    removed = api.delete_policy_files(project_id)
    ui.ok(f"policy files deleted ({len(removed)})" if removed else "no policy files")
    forget_agent(project_id, demo.agent)
    ui.ok(f"{demo.agent} registration and audit rows deleted")
    forget_assistant_chats(project_id)
    if app_post(demo, "/api/admin/reset"):
        ui.ok("app state reset (services, chats)")
    if demo.start:
        # A folder reset creates has no key in .env yet; a running app reads
        # .env only when it starts, so restart it if the key changed.
        keys = ("HEXGATE_API_KEY", "HEXGATE_PROJECT_ID")
        before = {k: read_env(demo.dir / ".env").get(k) for k in keys}
        ensure_key(demo, api)
        if procs.running(demo.proc) and before != {k: read_env(demo.dir / ".env").get(k) for k in keys}:
            start_app(demo, scripted=not openai_key_set())
        _register_and_put_policy(demo, REFERENCE / demo.start / "policy")
    if not demo.workspace:
        extra = sorted(p.name for p in demo.dir.iterdir()
                       if p.name not in {".env", ".venv", "__pycache__", "users.yaml", "pyproject.toml", "uv.lock",
                                         "CLAUDE.md", ".claude", "demo.toml", demo.package, demo.agent_file})
        if extra:
            ui.warn("left in the app folder by a take (check and remove by hand): " + ", ".join(extra))


def secure(demo: Demo, take: str | None = None) -> None:
    """Scene 2 without Claude: wrap, register, save the policy.

    By default the reference answer (agent_secured.py, policy/). `take` names a
    recorded answer instead, reference/<demo>/<take>/ with agent.py and
    policy/: the one a filmed Claude session wrote, so later scenes match it."""
    src = demo.ref / take if take else demo.ref
    if take and not (src / "agent.py").exists():
        raise SystemExit(f"no take {take!r}: {src}/agent.py is missing")
    ui.step(f"secure {demo.key} with {'the take ' + take if take else 'the reference answer'}")
    shutil.copyfile(src / "agent.py" if take else src / "agent_secured.py", demo.dir / demo.agent_file)
    ui.ok(f"{demo.agent_file} wrapped with HexgateRunner")
    _register_and_put_policy(demo, src / "policy")


def _register_and_put_policy(demo: Demo, policy: Path) -> None:
    """Register the agent in agent.py as it is now, then save `policy`."""
    if not (demo.dir / ".venv/bin/hexgate").exists():
        platform._run(["uv", "sync", "--python", "3.13"], demo.dir, f"Python packages for the {demo.key} app")
    env = {**os.environ, **platform.tool_env(), **demo.env, **read_env(demo.dir / ".env")}
    r = subprocess.run(
        [str(demo.dir / ".venv/bin/hexgate"), "register", "--agent", demo.register],
        cwd=demo.dir,
        env=env,
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        ui.fail("hexgate register failed:\n" + (r.stderr or r.stdout)[-1500:])
        raise SystemExit(1)
    ui.ok(f"{demo.agent} registered")
    put_policy(demo, policy)


def put_policy(demo: Demo, policy: Path) -> None:
    """Replace the project's policy files with the ones under `policy`."""
    api = Api()
    project_id = api.ensure_project(demo.project)
    api.delete_policy_files(project_id)
    # Imported files first: policy.yaml doesn't link until what it imports exists.
    files = sorted(
        p.relative_to(policy).as_posix()
        for p in policy.rglob("*.yaml")
        if p.name != "policy.yaml"
    )
    for name in [*files, "policy.yaml"]:
        api.put_policy_file(project_id, name, (policy / name).read_text())
    ui.ok(f"policy saved ({len(files) + 1} files)")


def status() -> None:
    ui.step("status")
    for name in (*platform.ALL_SERVICES, *[d.proc for d in all_demos()]):
        pid = procs.running(name)
        print(
            f"  {name:<12} {ui.green('running') if pid else ui.dim('stopped')}"
            + (f"  pid {pid}" if pid else "")
        )
    print(
        f"  {'docker':<12} {ui.green('running') if platform.docker_ready() else ui.dim('stopped')}"
    )
    print(
        f"  {'openai key':<12} {ui.green('set in demo/.env') if openai_key_set() else ui.yellow('missing (demo/.env)')}"
    )
    print(f"  {'asst model':<12} {_assistant_model_status()}")


def _assistant_model_status() -> str:
    """The model's name, never a key value."""
    try:
        model = platform.resolve_assistant_model(platform.assistant_settings())
    except platform.AssistantModelError as e:
        return ui.yellow(str(e))
    return ui.green(model.name) if model else ui.yellow("none: Assistant tab hidden (see demo/README.md)")
