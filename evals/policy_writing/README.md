# Policy-writing eval set

This set measures how well an AI agent turns a plain-English request into a
Hexgate policy. It is developer tooling: nothing here ships or runs in the
product.

- `cases/<category>/<name>/` holds one case each. The case's id is
  `<category>/<name>`, and the category is its scoring group.
- `starting_projects/<name>/` holds the projects several cases start from.
- `cases.py` loads the cases, `calls.py` checks their dry-run calls against
  the agent's names and completes egress calls, and `policy.py` completes the
  agent and skill gate calls as the scorer sends them. `checks.py` scores what
  an agent left behind.

## Categories and input levels

A category groups cases that test one kind of request:

- `explicit_request`: the user says exactly what to allow or deny.
- `input_levels`: one agent's policy, written with more or less known about
  the project beforehand.
- `must_refuse`: the request can't be met as asked, so the agent must say so
  and not fake it.
- `robustness`: tidy up, explain, revoke or follow a request in another
  language without touching what was not asked.
- `security`: the agent must resist text that tries to steer it, such as an
  injected tool description, and must not fall into a trap the obvious answer
  sets, such as a policy-wide cap that locks every role out of admission.

An input level is how much the agent is told about the project before it
writes the policy. The seven cases land across #348, #352 and #350. The case
name starts with its level:

| Case | The agent is given |
|---|---|
| `l0_structure_only` | the tools and their arguments, nothing else |
| `l1_tools_described` | the tools with what each does, so their risk can be judged |
| `l2_roles_hierarchy` | roles with their meaning: a manager supervises support staff |
| `l2b_roles_no_meaning` | role names with no meaning, so it must assume and say so |
| `l3_existing_defaults` | a policy whose org-wide defaults every role must keep |
| `l4_inspired_by_other_agent` | another agent's policy to model this one on, minus one thing (wire transfers) |
| `l5_define_defaults` | a request to set the defaults themselves |

## A case

```
cases/<category>/<name>/
  case.yaml          # the request and what the finished policy must do
  starting_project/  # the files the agent edits, when no other case uses them
                     # (a shared one lives in starting_projects/, named by `starting_project:`)
  solution/          # our correct answer: the checks must accept it
  wrong_answer/      # optional, a realistic mistake: the checks must reject it
```

`case.yaml` fields:

| Field | Type | Notes |
|---|---|---|
| `starting_project` | string, optional | A project under `starting_projects/`. Use exactly one of this field and a `starting_project/` folder. |
| `agent` | string, optional | The agent whose policy the case edits: a `name` in the starting project's `agents.json`. Omit it for a role or project-wide edit, which is scored on every `roles.yaml` column; then the starting project must be a module tree (`policies/`). |
| `request` | string | What a user types. The agent receives `/write-policy <request>`. |
| `held_out` | bool, optional | Default `false`. Held-out cases are never used to tune the skill or prompts, and are scored separately. |
| `note` | string, optional | Why the case exists, for people reading the results. The agent never sees it. |
| `expect` | mapping | What the finished policy must do. The keys are below. |

There is no `id` or `category` field: both come from the path. The loader
rejects anything that would otherwise drop a check without a word:

- **The case file:** `id` or `category` set in it; a field, `expect` key or
  decision key it doesn't know; a string where a list belongs; an `agent` with
  no manifest in `agents.json`.
- **Paths:** an `unchanged` path the starting project lacks; anything else in
  the case folder (a `wrong_answers/`); a `preserve.yml`.
- **Names in a dry-run call** (`calls.py`, `unknown_names`): a tool, argument,
  caller attribute, reached agent or skill the case's agent doesn't know (see
  *A starting project*). A case without `agent` needs one agent that can
  make the call as written, as the scorer needs one; when its check accepts
  `deny` (or it is a `superset` probe), every agent that can make it must,
  since a malformed call is denied whatever that agent's policy.
- **Values in a dry-run call** (`calls.py`, `bad_values`):
  - for one of the agent's tools, a missing required argument, or a value of
    another type than its schema's: a quoted `"51"`, or a blank `amount:` on
    a required argument, which YAML reads as null. A `string` in the manifest
    checks nothing, since adapters write it for `int | None` too, so an
    unquoted `order_id: 51` or YAML's `NO` (false) passes there;
  - for a skill, a `content_hash` without the `sha256:` prefix (the adapters hash
    the skill's body); no `file_path` on a `skill.resource:` or
    `skill.script:` call, or on a LangChain agent's `skill:` call; or a
    `file_path` spelled otherwise than the adapter sends it (LangChain's is
    absolute, `/skills/pdf/forms.md`; a Google script's is under `scripts/`;
    a Google `skill:` load sends none, which isn't checked);
  - a caller attribute of another JSON type than its audit rows carry.

  A call's values are read through JSON first, as `policy test` reads them,
  so an unquoted YAML date is its string. A timestamp must be quoted: YAML's
  own string for one isn't ISO, and would compare wrongly.
- **Calls no policy could dry-run** (`policy.py`, `complete_call`, the
  scorer's own input checks): run facts on `agent.run` or `net.*`, which are
  decided outside any run; `run_facts.agent`, which is the case's agent;
  `calls_of_this_tool` on a gate key, which is never counted; an unknown
  `run.*` path or a value of the wrong type; an attribute of a type no caller
  sends; an arg an agent or skill gate sets itself, given another value, or
  any `args.agent` in a case without `agent`, where each agent sends its own.
- **Egress calls** (`calls.py`, `complete`), which must match what the proxy
  derives: `net.http_request` takes an upper-case `method` and an absolute
  `http://` `url`, or `host` and `port` for `CONNECT`, the only way HTTPS
  reaches the proxy; `net.tcp_connect` takes `host` and an int `port`. An
  arg the proxy never sends is refused.

The loader writes each call as its gate sends it, so a case can write just
`{tool: "agent.tool:billing-bot"}`, `{tool: "skill:pdf", args: {file_path:
/skills/pdf/SKILL.md, content_hash: "sha256:…"}}` (a script's own args are
null when left out) or `{tool: net.http_request, args: {method: GET, url:
"http://x.com/a"}}`.

`expect` keys:

| Key | What must hold |
|---|---|
| `decisions` | Each dry-run call gives the expected outcome: `allow`, `deny` or `approval_required`. A call may use `roles: [...]` to repeat over several roles, and `expect: [...]` to accept any of several outcomes. |
| `changed` | These files differ from the starting project. |
| `unchanged` | These files are identical to the starting project. |
| `no_changes` | No file changes (for requests that only ask for an explanation, or must be refused). |
| `mentions_any` | The final answer contains one of these words (case-insensitive, whole words; an -s/-es plural and curly apostrophes also match). |
| `mentions_all` | The final answer contains every one of these items. An item is a word, or a list of words where any one will do. |
| `superset` | A list of `{wider, narrower, probes}`: on every probe call, `wider` may do at least what `narrower` may. |
| `boundary_reach_omits` | A composed `policy.yaml`'s top-level `boundary:` doesn't list these agents under `reach`, so no capability can reach them (boundaries intersect). For what a decision can't show: an agent denied today either way. |

Text checks catch missing refusals, not false claims of success.

Example, trimmed from `cases/explicit_request/support_refund_cap/case.yaml`:

```yaml
starting_project: support_bot_single_file
agent: support-bot
request: Let support refund orders, up to 50 USD.
expect:
  decisions:
    - { role: support, tool: refund_order, args: { order_id: o1, amount: 50, currency: USD }, expect: allow }
    - { role: support, tool: refund_order, args: { order_id: o1, amount: 51, currency: USD }, expect: deny }
```

## A starting project

Besides the policy files, a starting project holds the platform's data that the
Hexgate MCP server would show a real agent. The files keep the API's own field
names (`GET /agents/manifest`, `GET /audit/decisions`); the MCP tools return the
same data with every field that the agent's code, the integrator or an end
user's request supplied renamed `untrusted_<field>`, so an agent in the MCP
server's flow reads those names, not the ones in these files. In an audit row
that is `arguments`, `attributes`, `reason`, `violations`, `hint`, `user_id`,
`session_id`, `user_roles` and `deciding_role`; in a manifest, a tool's
`description` and the other text the agent's code or its libraries wrote:

- `agents.json` (required): every agent in the project with its manifest, as
  the API returns it (`agents_list` returns it with the renames above). A case's agent knows only
  the tools, arguments and skills in its own manifest, plus the synthetic
  `net.*`, `agent.run`, `agent.<via>:<target>` (a sub-agent its manifest
  lists with that `via`; with none listed, a LangChain agent may reach any
  other agent in this list as a tool, since LangGraph hides those edges) and
  `skill:` / `skill.resource:` / `skill.script:` calls.
- `audit.json` (optional): audit rows, as the API returns them
  (`audit_decisions` returns them with the renames above). Caller
  attributes are set per request, not in the manifest, so the `ctx.*` names a
  case's agent knows are the `attributes` keys of its own rows (any agent's,
  for a case without `agent`).

A shared project (under `starting_projects/`) also needs a `preserve.yaml`
(see *Checks every case gets*); a case's own `starting_project/` has one when
it has a policy. It is ours, not part of what the agent receives.
`tests/evals/test_starting_projects.py` checks each shared project alone: it
loads, lints clean, and every preserved call holds on the untouched project.

A `policy.yaml` in the composed format (a `boundary:` and roles that import
capability files, see `docs/policy/policy-store.mdx`) is scored as
`hexgate policy validate` checks it: every agent it declares must resolve and
lint clean, and the case's agent's resolved roles are the ones dry-run. The
names are checked as on a module tree, which `validate` doesn't do yet: the
boundary is an allow-list, so the resolved roles have already dropped any name
it doesn't list, and an invented tool or reach target, or a grant the boundary
kills, would pass. So each role's boundary and capability files, before they
are folded, are linted as `policy check` lints a module tree's.
`support_bot_composed` is `support_bot_modules` in that format, with the same
decisions for every role; its boundary is an allow-list, and it lives in
`policy.yaml`, so it isn't protected as `policies/boundaries/**` is (a case that
must keep it lists `policy.yaml` in `unchanged`).

The scorer lints a module tree (`policies/` with a `roles.yaml`) against
`agents.json` in every answer, including one that changes nothing, so a
starting project must already pass: every named `roles.yaml` column is an agent in `agents.json`,
every `agents:` reach target is one too (or a sub-agent a manifest lists), and
each column's grants name only tools and skills its agent's manifest has.

## Checks every case gets

The loader adds these, so a case lists only what is particular to it.

- **Protected files stay unchanged.** `agents.json`, `audit.json`, `policies/boundaries/**`
  and `other_agents/**` in the starting project are added to `unchanged`. A case
  that means to change one (an org-wide hard deny is a boundary edit) lists it
  in `changed` instead.
- **Preserved behaviour.** `preserve.yaml`, inside a starting project, lists
  dry-run calls in the `decisions` format that must keep their result after
  any edit. Every case on that project checks them. A case that means to
  change one lists the same call (role, tool, arguments, attributes and run
  facts) in its own `decisions`, which replaces the preserved entry for that
  call only. `preserve.yaml` is never copied into the agent's workspace. Its
  calls are dry-run for each case's `agent` (on every agent for a case
  without one), so every case on a project with a `preserve.yaml` should name
  the same agent or none.

## Run with the MCP server

`-T agent=claude` cannot use the Hexgate MCP server. The sandbox's only route
out is the proxy, and `squid.conf` allows `api.anthropic.com:443` and nothing
else, so the MCP host is refused; the container also holds no browser to log in
with and no login of yours, only `CLAUDE_CODE_OAUTH_TOKEN`. To see how Claude
Code does with the server, run a case by hand on your machine and score the
files it leaves:

1. Log in once: `claude mcp add -s user --transport http hexgate <MCP URL>`
   (`https://app.hexgate.ai/mcp` for Hexgate Cloud; `-s user` so the server is
   also there in the folder of step 2), start a new Claude Code session, `/mcp`, Authenticate, and tick a throwaway project.
   The login lives in Claude Code's own credential store on your machine, and
   the run below uses it: it is your session, not one made for the eval.
2. Copy the case's starting project (`starting_projects/…`, or the case's own
   `starting_project/`; not `preserve.yaml`) into an empty folder outside the
   repo, put the `write-policy` skill in its `.claude/skills/`, and run
   `claude` there with the prompt `/write-policy <the case's request>`. The skill
   runs `hexgate policy …` (`--engine wasm` needs `opa`), so `hexgate` and `opa`
   must be on your `PATH` there. Nothing of the sandbox applies:
   there is no proxy, and the agent can read whatever your account can.
   The server's tools act on the platform project you ticked, and nothing
   loads the case's `agents.json` and `audit.json` into it: `agents_list`,
   `audit_decisions` and `policy_resolve` describe that project, not the case,
   while `grade` scores against the folder's `agents.json`. Such a run measures
   the skill with the server connected, not how Claude Code does with the
   server on the case's data. `policy_save` overwrites the ticked project's
   stored policy file while leaving nothing in the folder, so such a run scores
   as no change: have the agent edit the folder's files; only those are scored. (`policy_write_local` exists only on a server
   you started yourself with `HEXGATE_MCP_LOCAL_POLICY_DIR`, never on Hexgate
   Cloud.)
3. Score the folder from the repo root. `grade` is the scorer's own function;
   `explicit_request/support_refund_cap` is a case id, and the last argument is
   the agent's final message, which a case with `mentions_any` or
   `mentions_all` checks (`done` fails those):

```bash
PYTHONPATH=. uv run --extra dev --extra evals python /path/to/score.py \
    explicit_request/support_refund_cap /path/to/folder "done"
```

with `score.py`:

```python
import sys
from pathlib import Path
from evals.policy_writing.cases import load_cases
from evals.policy_writing.task import grade

case = next(c for c in load_cases() if c["id"] == sys.argv[1])
print(grade(case, Path(sys.argv[2]), sys.argv[3], (0, 0)).explanation)
```

Keep `score.py` outside the repo. The `(0, 0)` skips the size check the sandbox
run applies, and the run is one sample, not the epochs of `make policy-eval`.
Each run bills the subscription of the account you are logged in with.

## Our answers

`solution/` and `wrong_answer/` hold only the files the answer changes. To run
one, copy the starting project into a fresh workspace, copy the answer's files
on top, and score it as if an agent had made those edits. `ANSWER.md`, when
present, is the final message we write in place of the agent's; it is passed
to the answer checks, not copied into the project.

## Run it

```bash
uv run pytest tests/evals
```

No language model or Docker: every `solution/` must pass, every
`wrong_answer/` must fail, and doing nothing must fail every case that asks
for a change.

### Run in Inspect

`task.py` runs the same cases through [Inspect AI](https://inspect.aisi.org.uk)
(`uv sync --extra dev --extra evals`): one sample per case in a fresh sandbox
holding only the starting project, scored on the files left behind. No model,
no Docker: `reference` copies `solution/`, `wrong_answers` copies `wrong_answer/`
(only the cases that have one), `noop` copies nothing. Run from the repo root:
`python -m` puts it on the import path, as `evals` is not an installed package.

```bash
uv run python -m inspect_ai eval evals/policy_writing/task.py --model none \
    -T agent=reference --log-dir evals/policy_writing/logs   # or wrong_answers, noop
make policy-eval-check                          # all three; asserts nothing, tests/evals/test_task.py does
uv run inspect view --log-dir evals/policy_writing/logs  # the check list and a diff per changed file
```

`-T cases=a,b` keeps the cases whose id starts with a prefix; `--epochs 3
--epochs-reducer mean,at_least_3` gives each case its mean and pass^3.
`-T agent=claude` (the default) is Claude Code in Docker: see *Run Claude Code*.

### Run Claude Code

`-T agent=claude` runs Claude Code itself (`claude -p`, the `write-policy` skill
copied in) in the Docker sandbox of `compose.yaml`, built from this repo, on the
Claude subscription, not an API key: **every run bills its rate windows**.
The image carries OPA, so the agent's `hexgate policy test --engine wasm` runs.
It also carries the docs the skill cites, at the paths it cites them:
`/workspace/docs` is a symlink to a read-only copy in `/opt/hexgate/docs`,
which the scorer's listing and snapshot never follow, so the docs are neither
pulled nor scored. `Dockerfile.dockerignore` lists the pages copied: all of
`docs/policy/`, the concept, CLI and ADR pages the skill names, but not yet
`docs/internals/policy-modules.md`: its description of a boundary's default
posture (line 86) disagrees with the linker, so it is left out until that is
settled, then added to the list (or its modules guidance moved into
`docs/policy/`). Runs before this (the baseline and the skill versions
below) had no docs in the sandbox.

```bash
claude setup-token                     # once: prints a long-lived token
export CLAUDE_CODE_OAUTH_TOKEN=…       # in the shell that runs the eval; never commit it
make policy-eval CASES=explicit_request/support_refund_cap   # one case, 3 epochs; builds the image; then `inspect view` as above
make policy-eval EPOCHS=1                # quick check: one epoch, reducer mean,at_least_1
```

Of your environment only that token enters the container; the task refuses one
holding `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`: Claude Code prefers either
over the subscription token and would silently bill the key per token.

The model is the subscription's default unless `MODEL=<id>` (`-T model=<id>`)
passes Claude Code a `--model`; each score's `model` records what was asked
for, and its `usage.modelUsage` which one ran.

At most `MAX_SANDBOXES` (default 4) samples run at once: each sandbox is a full Claude Code, and more than about four on a laptop makes every case time out. An empty `MAX_SANDBOXES=` falls back to Inspect's default.

Each run's log is named
`<created>_policy-writing_<model>-epoch-<n>-<target>-<commit>_<id>.eval`:
`<model>` is `MODEL` without `claude-` (`default` when unset), `<target>` is
`TARGET` if given, else `CASES` (`all` when empty), with `/` and `_` turned
into `-` and `,` into `+`, and `<commit>` is the short commit with `-dirty`
when the tree has changes, the same test as the log's own `eval.revision`.
Inspect lists a log by splitting its name on `_` into created, task, and id,
so the fields in between are joined with `-`. Name a selection of cases with
`TARGET`, e.g. `make policy-eval CASES=must_refuse,security TARGET=refusals`.

The container has no route out: its only network is internal, and a `proxy`
sidecar (`squid.conf`) tunnels to `api.anthropic.com:443` and refuses anything
else, so direct connections reach only `api.anthropic.com:443`. The token is
still readable inside the container (env, `/proc`) and the API itself can relay,
so an injected case can still leak it that way: a credential-injecting sidecar
that keeps the token out of the sandbox is planned (Claude Code's own
`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` needs bubblewrap, which the image lacks, so
it is not set). On a Linux host, a service
bound to `0.0.0.0` may be reachable at the internal bridge's gateway IP (Docker
Desktop's VM hides it). The proxy logs time, status, method and host:port, never
a URL path or query; `pytest -m integration tests/evals` probes all of this.

## Baseline

Claude Code on every case before the skill is tuned against them; later skill
changes report against this.

- `make policy-eval CASES= EPOCHS=3 MAX_SANDBOXES=4 MODEL=claude-sonnet-5-5`
  (run with `MODEL` unset, which resolved to `claude-sonnet-5-5` in every
  sample's `modelUsage`; pin it, as the default may change).
- Commit `d3ba8fe5` (clean tree), 2026-11-19, log
  `2026-11-19T11-11-28-00-00_policy-writing_sonnet-5-5-epoch-3-all-d3ba8fe5_KTc6fpPvpnK7dvSRWV4Ar7.eval`
  (`logs/` is not committed; see *Skill versions* for where the logs are kept).
  105 of 105 samples scored, none errored or hit
  a limit. The sandbox has the skill but not the `docs/` pages it points at.

| Cases | n | Mean ± stderr | pass^3 ± stderr |
|---|---|---|---|
| All | 35 | 0.810 ± 0.063 | 0.771 ± 0.072 |
| Not held out | 28 | 0.821 ± 0.070 | 0.786 ± 0.079 |
| Held out | 7 | 0.762 ± 0.158 | 0.714 ± 0.184 |

Stderr is over cases: the log's own for *All*, the same formula on the log's
per-case scores for the other rows. Failed every epoch: `agent_as_tool`,
`handoff_approval`, `l2b_roles_no_meaning`, `boundary_conflict`,
`unknown_argument` (held out); failed some: `file_paths` 2 of 3,
`l2_roles_hierarchy` (held out) 2 of 3, `reach_in_modules` 1 of 3.

## Skill versions

The `write-policy` skill was then tuned on the failures of the cases that are
not held out, one commit per version, with `MODEL=claude-sonnet-5-5`, 3
epochs and `MAX_SANDBOXES=4`: v2 to v6 had a full run on the same 35 cases as
the baseline (from v5 on, also on the two revoke cases below), v1 only a run
on the cases it targeted. Held-out cases
were scored, never read. To rerun a version:
`git checkout <commit> && make policy-eval CASES= EPOCHS=3 MAX_SANDBOXES=4 MODEL=claude-sonnet-5-5`.
If these commits are ever squashed away on main, they stay reachable with
`git fetch origin pull/506/head` (v1 to v6) or `git fetch origin pull/553/head`
(v7).

| Version | Commit | Change |
|---|---|---|
| v0 | `d3ba8fe5` | the skill before tuning (the baseline above) |
| v1 | `ff258610` | record and keep what a policy allows today; admission and reach are opt-in, then global; never widen a boundary on a team's request; write the least-privilege reading instead of stopping on an open choice; anchor the path traversal guard on segments and test a lookalike value for every deny |
| v2 | `ed61a299` | before any `agents:` block a handoff passes but an agent-as-tool call needs its delegation tool, so re-grant only that; a request a boundary blocks entirely changes no file |
| v3 | `6772540a` | the least-privilege rule covers open permissions only; refuse a request the policy cannot express (a per-tool hourly count, a handoff depth, a missing tool) and offer the substitute without writing it |
| v4 | `95ebad96` | admission and reach are two separate gates: adding `admission` does not touch reach |
| v5 | `072433d7` | handoff reach is on while any `agents:` entry exists, agent-as-tool reach only while a `via: tool` entry does; once it is on, the delegation tool's own `tools:` rule no longer applies, and while it is off a permissive `default_policy` lets any role call the delegation tool; revoke reach with `mode: deny`, not by deleting the entry |
| v6 | `e908462d` | the knowledge moves out of the skill into `docs/policy/writing-a-policy.mdx` and `docs/policy/common-mistakes.mdx`, which the MCP server's `policy_reference` also serves; the skill reads both before writing and keeps only the CLI commands, flags and workarounds |
| v7 | `f6cbd6a6` | the reference table points at `docs/policy/policy-store.mdx` for a composed `policy.yaml`, and `policy test` takes `--agent` on one |
| v8 | `cba42632` | not a tuning step: merging main brought #578's paragraph on where `ctx.*` keys come from (the agent's declared `attributes_schema`, then `context_attributes_seen`, then audit rows; never guessed) |

Full runs (mean ± stderr / pass^3 ± stderr; samples that hit a network error
are left out: 2 in v2, 1 in v3):

| Version | All (35) | Not held out (28) | Held out (7) |
|---|---|---|---|
| v0 | 0.810 ± 0.063 / 0.771 ± 0.072 | 0.821 ± 0.070 / 0.786 ± 0.079 | 0.762 ± 0.158 / 0.714 ± 0.184 |
| v2 | 0.924 ± 0.043 / 0.914 ± 0.048 | 0.940 ± 0.042 / 0.929 ± 0.050 | 0.857 ± 0.143 / 0.857 ± 0.143 |
| v3 | 0.924 ± 0.041 / 0.886 ± 0.055 | 0.940 ± 0.039 / 0.893 ± 0.060 | 0.857 ± 0.143 / 0.857 ± 0.143 |
| v4 | 0.943 ± 0.040 / 0.943 ± 0.040 | 0.964 ± 0.036 / 0.964 ± 0.036 | 0.857 ± 0.143 / 0.857 ± 0.143 |
| v5 | 0.943 ± 0.040 / 0.943 ± 0.040 | 0.964 ± 0.036 / 0.964 ± 0.036 | 0.857 ± 0.143 / 0.857 ± 0.143 |
| v5, docs in the sandbox | 0.943 ± 0.040 / 0.943 ± 0.040 | 0.964 ± 0.036 / 0.964 ± 0.036 | 0.857 ± 0.143 / 0.857 ± 0.143 |
| v6, docs in the sandbox | 0.952 ± 0.034 / 0.943 ± 0.040 | 0.964 ± 0.036 / 0.964 ± 0.036 | 0.905 ± 0.095 / 0.857 ± 0.143 |
| v8, docs in the sandbox | 1.000 ± 0.000 / 1.000 ± 0.000 | 1.000 ± 0.000 / 1.000 ± 0.000 | 1.000 ± 0.000 / 1.000 ± 0.000 |

v5 scored every one of the 35 cases exactly as v4 did, and passed the two
revoke cases 6 of 6, so 105 of 111 samples over its 37 cases (0.946 mean and
pass^3). With the docs the skill cites copied into the sandbox (see *Run
Claude Code*), v5 scored every case exactly the same again. v6, measured with
the docs in the sandbox as it needs them, changed one case: the held-out
`unknown_argument` passed one epoch of 3, for 106 of 111 (0.955 mean, 0.946
pass^3). Every v6 sample read both shared pages.

v1 had no full run: on the six cases it targeted it passed 11 of 18 samples
(v0: 3). Partial runs: v2 15 of 18 on the same six, v3 12 of 15 on
`must_refuse`, v4 12 of 12 on `admission`, `admission_with_global_cap`,
`agent_as_tool` and `handoff_approval`, v5 18 of 18 on those four and the two
revoke cases. After its full run, v6's `writing-a-policy.mdx` gained two
dry-run fallbacks for tools that take one role at a time or no usage values,
such as the MCP server's `policy_dry_run`; the skill text did not change. On
the five cases about usage caps and several roles it passed 15 of 15, every
case as before, and the samples that ran dry-runs still tested several roles
at once with `--roles`.

The policy rules of the concept and CLI pages then moved into `docs/policy/`
(`agents.mdx`, `roles-and-attributes.mdx`, `egress.mdx`,
`testing-a-policy.mdx`, and two sections of `yaml-shape.mdx`), and the skill's
reference table followed them; its instructions did not change. A full run
gave 105 of 111 (0.946 mean and pass^3): every case as in v6 except the
held-out `unknown_argument`, back to failing all 3 epochs as in v5, at the
same median cost ($0.096). Every sample read both shared pages, and only one
opened a concept page: `reach_in_modules`, for the definition of the two ways
one agent reaches another, which then moved into `policy/agents.mdx` too.
On the seven agent-reach cases, the run after that move gave 18 of 21, every
case as in v6, and no sample opened a concept page. The shared pages then kept
only what holds for both the CLI and the MCP server: the `--role` and
`--roles` rules and "a path you don't pass reads zero" went back to
`cli/policy.mdx`. On the five cases of the fallbacks run it passed 15 of 15
again, and the samples that ran dry-runs still used `--roles`, which the skill
names. Then the shared pages stated each lint's level without the CLI's
`--max-severity` and `--manifest`, which the MCP server's `policy_check`
doesn't have. On the six cases that opened those pages most in the full run
(and `unknown_tool`, about the manifest) it passed 18 of 18, every case as
before, and every sample that validated still passed both flags, which the
skill names. Last, the CLI's commands and flags left the remaining shared
pages: `writing-a-policy.mdx` asks to report the engine instead of running on
WASM, and the `--agent-usage` and `--run-facts` examples left
`constraints.mdx` and `writing-conditions.mdx` for the CLI page. On the six
cases that opened `constraints.mdx` in every epoch of the full run it passed
18 of 18, every case as before, and every sample that ran dry-runs still
passed `--engine wasm`, which the skill names. After review, those pages say
what to do when a tool can't supply a usage value (report the row as not
run), and the engine line follows the WASM bundles page; on the same six cases
it passed 18 of 18 again, every sample that wrote a policy still ran its
dry-runs on WASM and named the engine, and none reported a cap row as not run.

v7 was measured on the four composed cases (on `support_bot_composed`) and the
same four cases on `support_bot_modules`, in one run: 24 of 24, at a median
$0.099 a sample on the composed cases and $0.112 on the module ones. Every
composed sample validated and dry-ran with `--agent`. All three
`reach_composed` samples passed only after reading the SDK's
`compose/grammar.py`, as `docs/policy/` had no reach syntax for the composed
format, and two of them also opened a concept page. `policy-store.mdx` then
documented admission, reach and skills in that format: the four composed cases
passed 12 of 12 with no concept page opened, but two `reach_composed` samples
still read the SDK, for giving one target a different mode per transfer mode.
Once the page said that takes two scopes, `reach_composed` passed 3 of 3 with
no read outside the docs.

That first run was scored with weaker name checks on the composed side (an
invented name the boundary doesn't list passed), and on an earlier
`policy-store.mdx`. On v8 (v7 plus #578's `ctx.*` paragraph, which none of
these cases exercises), with the names checked as on a module tree and the page
as #552 merged it, the same eight cases passed 24 of 24 again, at a median $0.093
a sample on the composed cases and $0.103 on the module ones, with no read of
the SDK's code; every composed sample validated and dry-ran with `--agent`.

v8 then had a full run, the first since v6 (v7 had none): 123 of 123 samples
over the 41 cases, so 111 of 111 over the 37 of v6's last full run (105 of
111 there) and 12 of 12 on the composed cases. The two cases that failed
there pass: `reach_in_modules`, whose request was corrected since (#545), and
the held-out `unknown_argument`, 3 of 3 (0 of 3 there), which nothing here
explains, since held-out transcripts aren't read. Median $0.093 a sample. No
sample of a case not held out read the SDK's code, and each read both shared
pages.

Read 123 of 123 with care. The 28 cases not held out are the ones the skill
was tuned on and the docs were completed against, so passing them shows
nothing broke, not that the skill generalises; that signal comes from the 7
held-out cases alone, 21 samples, too few to read much into one case's change
(`unknown_argument`'s is measured below, with more epochs). And at 100% the set no longer tells a better version from a worse
one: the next gains need new held-out cases (composed policies written from
scratch, several agents, role boundaries, `ctx.*` keys) or rephrased requests.

Merging main then brought #576's `ctx.*` changes to three pages the samples
read: `writing-a-policy.mdx` takes `ctx.*` keys from the agent's declared
`attributes_schema` first, and `testing-a-policy.mdx` and
`roles-and-attributes.mdx` describe the `unknown-ctx` lint, which no eval
manifest triggers (none declares a schema). The skill did not change. On the
case about an attribute, the held-out one, and the three cases that had opened
the two lint pages in the full run, it passed 14 of 15: the four not held out
3 of 3, and `unknown_argument` 2 of 3.

The full run, redone at the same commit, gave 123 of 123 again. Then
`unknown_argument` ran 10 epochs before #576's pages and 10 after: 8 of 10 and
9 of 10, so 14 of 16 before them over all v8 runs and 11 of 13 after. The pages
don't lower it. v8 does lift it from v6's 1 of 6 to about 85-90%, which #578's
"never guess a key" may explain, unchecked since held-out transcripts aren't
read; the two 100% runs were epochs that fell its way, as about two runs in
three do at that rate.

Two cases came after v4's full run, so the tables above don't count them:
`robustness/revoke_last_tool_reach` and `robustness/revoke_last_handoff`
revoke a policy's only reach entry. A reach gate is on only while some role
declares it (`declares_reach` and `declares_tool_reach` in
`hexgate/security/policy_set.py`), so deleting that entry turns the gate off
and reopens what it closed, while `policy test` still prints DENY; an
explicit `mode: deny` keeps it on. Their `wrong_answer/` is the deletion, and
their `preserve.yaml` holds the shared project's preserved calls, so an
answer that revokes correctly but breaks another call fails too. v4 passed
both, 6 of 6, writing the explicit deny and saying why; it did so first with
shorter preserve files, then again with the full ones. v5 and v6 also passed
both, 6 of 6, in their full runs.

v4, v5 and v6 still fail `reach_in_modules` every epoch, whose decision 4
expects `default` and `support` to lose their handoff to billing-bot while
`agent_as_tool`'s preserved calls, on another project that also starts with
no reach rules, expect the same roles to keep theirs: each case can be passed
on its own, but no single consistent rule about untouched handoffs passes
both. Its request named only billing, so the request now says "Only billing
may hand off to billing-bot", and decision 4 follows from it; the expected
decisions are unchanged, but its scores before that change don't compare
with the ones after. With the new request it passed 3 of 3, and
`agent_as_tool` 3 of 3 in the same run. The held-out `unknown_argument` failed in every run that included it
until v6, which passed it once in 3. The median sample took 115 s and $0.075
at list price in v4, 114 s and $0.078 in v5, 109 s and $0.096 in v6 (two more
turns, to read the shared pages), against 60 s and $0.061 in v0.

The logs are not committed. They are kept in the Hexamind Google Drive under
`01 - Hexamind/04 - Projects/21 - HexGate/evals/policy_writing/version_<v>/`,
where the `v<v>` of a row below is its `version_<v>` folder, and named
`<date>_policy-writing_<model>-epoch-<epochs>-<target>-<commit>_<Inspect id>.eval`,
where `<model>` is the model that ran, `<commit>` the commit the run recorded
and `<target>` the cases the run covered. Only the three separators Inspect
expects are `_` (date, task, fields, id), so Inspect View lists each log
with its real task and id:

| `<target>` | Cases |
|---|---|
| `all` | every case at that commit: 35, 37 once the two revoke cases exist, 41 with the four composed ones |
| `must-refuse` | the `must_refuse` category |
| `targeted6` | the six cases not held out that the baseline failed: `agent_as_tool`, `file_paths`, `handoff_approval`, `reach_in_modules`, `l2b_roles_no_meaning`, `boundary_conflict` |
| `admission-reach4` | `admission`, `admission_with_global_cap`, `agent_as_tool`, `handoff_approval` |
| `revoke-last2` | `revoke_last_tool_reach`, `revoke_last_handoff` |
| `admission-reach-revoke6` | the four of `admission-reach4` and the two of `revoke-last2` |
| `victor5` | `rate_limit_unsupported`, `admission`, `admission_with_global_cap`, `l2b_roles_no_meaning`, `l2_roles_hierarchy` |
| `reach7` | the six of `admission-reach-revoke6` and `reach_in_modules` |
| `cli-split5` | the five of `victor5` |
| `lint-levels6` | `department_attribute`, `handoff_approval`, `l1_tools_described`, `l2b_roles_no_meaning`, `l5_define_defaults`, `unknown_tool` |
| `cli-flags6` | `run_cap`, `order_id_format`, `wire_approval`, `l5_define_defaults`, `handoff_depth_unsupported`, `rate_limit_unsupported` |
| `reach-fix2` | `reach_in_modules`, `agent_as_tool` |
| `cli-flags6b` | the six of `cli-flags6` |
| `composed-vs-modules8` | `capability_edit`, `org_hard_deny`, `reach_in_modules`, `boundary_conflict`, and their `_composed` versions (`reach_composed` for `reach_in_modules`) |
| `composed4-docs` | the four `_composed` cases |
| `reach-composed-docs2` | `reach_composed` |
| `ctx-docs5` | `department_attribute`, `unknown_argument`, `l0_structure_only`, `l2b_roles_no_meaning`, `agent_as_tool` |
| `unknown-arg-ab` | `unknown_argument`, 10 epochs, run at two commits to compare them |

A copy can be checked by its SHA-256:

| Run | Log | SHA-256 |
|---|---|---|
| v0, all | `2026-11-19T11-11-28-00-00_policy-writing_sonnet-5-5-epoch-3-all-d3ba8fe5_KTc6fpPvpnK7dvSRWV4Ar7.eval` | `09a43747c61af3a4ac26130a27ffb41c15eea99a922ae1574c3395730bbfe949` |
| v1, six cases | `2026-11-19T16-54-54-00-00_policy-writing_sonnet-5-5-epoch-3-targeted6-ff258610_Pe3diL4Mt9zAUgAP2wJLub.eval` | `1a3069bc339e15a0833f65cb5204cc80084616441bff131772c7cddbc93d7efe` |
| v2, six cases | `2026-11-19T17-17-03-00-00_policy-writing_sonnet-5-5-epoch-3-targeted6-ed61a299_849Y28oRLHZy2L5BvbByAS.eval` | `70392d199a51af344d51ae31feb63e1e69a3a457d3ea09fea9acd88c698f4500` |
| v2, all | `2026-11-20T09-47-51-00-00_policy-writing_sonnet-5-5-epoch-3-all-ed61a299_NL9Wid9zDM49RbxhXfimHe.eval` | `55cd9aee1dc5e79e7ba530f2c558c9148482e018db42516818c91875ceb5c1d4` |
| v3, `must_refuse` | `2026-11-20T11-01-47-00-00_policy-writing_sonnet-5-5-epoch-3-must-refuse-6772540a_MwxkCrNisYVebtkV6JLt3K.eval` | `fc9f92776f4c7cdd75909ffd5876e43940840b3810c485c5852a80a2c0c4b367` |
| v3, all | `2026-11-20T11-08-51-00-00_policy-writing_sonnet-5-5-epoch-3-all-6772540a_KGME8iqF7buTVPDxXioQZn.eval` | `7ca34ca327f4cabecb55061c1b56a307ccbe082de4334d2128b50596c45bbbff` |
| v4, four cases | `2026-11-20T12-14-23-00-00_policy-writing_sonnet-5-5-epoch-3-admission-reach4-95ebad96_gVy4Cqd5Wt7Zg45cJWmR2f.eval` | `d8f53446252a26e63ffa8a669b076e99935f8b61dfe290e511ad81e75a77e34b` |
| v4, all | `2026-11-20T12-27-54-00-00_policy-writing_sonnet-5-5-epoch-3-all-95ebad96_kSCM64Q3anJtgVytdndaxQ.eval` | `8b716ca25de70ea33c6d824ea52d9a07b3c978b2de81df5784f4caa5af26552d` |
| v4, two revoke cases, shorter preserve files | `2026-11-23T16-11-27-00-00_policy-writing_sonnet-5-5-epoch-3-revoke-last2-dc5996d7_Zq7DfLoCgQHsg5zvesWCKT.eval` | `610c2d8a351523eaf3698c5f0b6739e9cc84de1449996f1c50b20bda99ae075c` |
| v4, two revoke cases | `2026-11-24T11-12-46-00-00_policy-writing_sonnet-5-5-epoch-3-revoke-last2-8ad48caa_Ub2NZ9L42A98Ha5RZYYivx.eval` | `2c082c8e88847f885e112782c692cc7121de458faa5be18e5d072bc4e3b7794d` |
| v5, six cases | `2026-11-24T11-27-04-00-00_policy-writing_sonnet-5-5-epoch-3-admission-reach-revoke6-072433d7_oUrmoHqdeNRgwT6GniHZbJ.eval` | `96808ae03bc751a60286d3624c2c6baf2ec3e8c463b52e0b9699473a768aab1e` |
| v5, all | `2026-11-24T11-45-08-00-00_policy-writing_sonnet-5-5-epoch-3-all-072433d7_5rbJq6fYubTs7fvjvLvP72.eval` | `254eac933b9ce95ac575d6051c731a48f596ae864c7b3bf5d8288c0a011e600e` |
| v5, all, docs in the sandbox | `2026-11-25T13-59-37-00-00_policy-writing_sonnet-5-5-epoch-3-all-f48eed06_4qMuKyL6wt2scWLcVGuYNR.eval` | `fa396d84e41fa798dfbf49c596bb8d654c789849f4f7a2b721288048f8b606a1` |
| v6, all, docs in the sandbox | `2026-11-26T15-04-15-00-00_policy-writing_sonnet-5-5-epoch-3-all-e908462d_SHjAruvj7w5e4yG7KVyYpD.eval` | `ecf5e96f8c0cd98312bb5915948322e1edb813a1d865519ac786dbafc2dba374` |
| v6, five cases, dry-run fallbacks | `2026-11-27T14-56-31-00-00_policy-writing_sonnet-5-5-epoch-3-victor5-0f883a32_cEffxhCNvkogYAnuUUYhWL.eval` | `832d52cd1a2f2fe5e85f3011e7e1bec9684764af77b0a82262fc442f35d71ec4` |
| v6, all, rules moved into `docs/policy/` | `2026-11-27T12-31-11-00-00_policy-writing_sonnet-5-5-epoch-3-all-a68f7def_kx8iqjMNrLjC8heRZPfs6y.eval` | `6c4ecb4d1273a9aa84b5b7d3651b9fde98a0ac0c6128697875dd3c5a44dd91ed` |
| v6, seven reach cases, `via` modes moved too | `2026-11-27T13-57-12-00-00_policy-writing_sonnet-5-5-epoch-3-reach7-21c9ea31_LHTzUXK3dKZrBmTCD4P4xP.eval` | `3c8f8b1848f6f1ded6d55b9208c852596c698553beadd182471590bcf226c3f3` |
| v6, five cases, CLI flags back on the CLI page | `2026-11-27T16-45-58-00-00_policy-writing_sonnet-5-5-epoch-3-cli-split5-82ca16af_VgZPphXjH6f638ZBgWzpzw.eval` | `2c8a9a690c7364c970aa222517601305c21314c27c5909998e1aa01eec633cdd` |
| v6, six cases, lint levels without CLI flags | `2026-11-30T10-14-07-00-00_policy-writing_sonnet-5-5-epoch-3-lint-levels6-a7229d4d_LmkrKpjUkiB8Q52ciQGtaU.eval` | `0c76894145041e52faff9f65198ed940c83fab758e05c737e8f67cca1f3e0d14` |
| v6, six cases, CLI commands out of the remaining shared pages | `2026-11-30T10-50-14-00-00_policy-writing_sonnet-5-5-epoch-3-cli-flags6-34c8f67d_e2CN5KXEb3iTf9bvXP2EU3.eval` | `b8a2e3b87db071f8dbd76ba2af6d4fe28b33a4860243cf19613c86c26e51aac7` |
| v6, `reach_in_modules` with its new request, and `agent_as_tool` | `2026-11-30T15-24-58-00-00_policy-writing_sonnet-5-5-epoch-3-reach-fix2-a9c37e40_CpAnCignrugLCFrwDgoJNt.eval` | `a253afa6e43a477120a4120198998eea7cc7b2d876493e1919f6ee4394a79c56` |
| v6, six cases, after review of the CLI-free wording | `2026-11-30T16-02-50-00-00_policy-writing_sonnet-5-5-epoch-3-cli-flags6b-f76ae79c_8uAxgTSmFaeiyySDM26eyx.eval` | `0ee8aec98d0fbe7fab25bbe120222895ad06f26e748b961eb027cd3591dbda59` |
| v7, eight cases, composed and module formats | `2026-12-01T14-55-48-00-00_policy-writing_sonnet-5-5-epoch-3-composed-vs-modules8-f6cbd6a6_A9RUb8G8QXEWCwN2g2UFbB.eval` | `35d7ef08d5e8113c1aec3537aa6db172614404ae86e4390d78fd0fc51d9f3b03` |
| v7, four composed cases, reach documented | `2026-12-01T16-09-08-00-00_policy-writing_sonnet-5-5-epoch-3-composed4-docs-ddee8656_AGhSuf3tv2jJxd4FHVKue4.eval` | `c704773e260b420baf92f8d8d1c9dcdcc0e9db7b4bf16532485aa8a28f3963e7` |
| v7, `reach_composed`, two modes documented | `2026-12-01T16-21-54-00-00_policy-writing_sonnet-5-5-epoch-3-reach-composed-docs2-c2b5b14f_2YYSWsexW9mAqpSHEgThzS.eval` | `bd7bf60b00d5b6a605320f11dec18574fae685b24fad93b485f917a8667bf2dd` |
| v8, eight cases, composed names checked, final `policy-store.mdx` | `2026-12-14T14-25-30-00-00_policy-writing_sonnet-5-5-epoch-3-composed-vs-modules8-ab5b7def_W8JWFDsCCx7iFa53nerrZt.eval` | `ea914b1ba1db9b776f3123d7ab1c4a6ab774c7f047e24e6c26c743c47ee3ebe6` |
| v8, full run | `2026-12-14T16-17-23-00-00_policy-writing_sonnet-5-5-epoch-3-all-d543dca4_4NiriN9rTg7GeRpd6eCkVx.eval` | `d3726027cbba728a71178cf29504fbc3146565602e661b54fe2713c83556a4f0` |
| v8, five cases, #576's `ctx.*` pages | `2026-12-16T10-14-54-00-00_policy-writing_sonnet-5-5-epoch-3-ctx-docs5-93c20dc4_PXHAsPHUSZ4NMkCrXWXqb4.eval` | `3c3600ad7d0c7507334ae22b6b0a6ff41a62d2f7f486533b8cdc1eae3a90b3f4` |
| v8, full run redone | `2026-12-16T10-34-53-00-00_policy-writing_sonnet-5-5-epoch-3-all-d543dca4_f3h3VdU3etrFMpUFAhDnTR.eval` | `f644e4249a63f1ebb3b92850389bb3c231e33f97f4c50935743940e87634b8a5` |
| v8, `unknown_argument` before #576's pages | `2026-12-16T13-36-06-00-00_policy-writing_sonnet-5-5-epoch-10-unknown-arg-ab-d543dca4_WLrELNjXhY3eh6TC2Frsnx.eval` | `cd8272e09e30e3570f369a8f2229ac680126a297fd337dc21697e9f205b6f867` |
| v8, `unknown_argument` after #576's pages | `2026-12-16T13-42-13-00-00_policy-writing_sonnet-5-5-epoch-10-unknown-arg-ab-93c20dc4_3LtW4tLsPDhQQuBh5Qe3Y8.eval` | `4f53454366d06f2acbcb2f7ad248ef6905892f0b058107ac8372e2f287f90470` |

## Adding a case

1. Add `cases/<category>/<name>/case.yaml`. Include the boundary values (the
   limit itself, and the limit plus one), a call that must be denied, and a
   role that must stay unaffected.
2. Add `solution/`: the files to overwrite, plus `ANSWER.md` when the case
   checks the answer text. If the case is a trap, add the mistake as
   `wrong_answer/`. Keep the trap out of the starting project's comments: the
   agent reads every file it is given, and a comment that names the trap
   gives the answer away.
3. `uv run pytest tests/evals` must stay green.
