# Demo: guards, what a policy can't see (Shipyard, part 2)

Everything runs locally. It picks up where the DevOps demo
([SCENARIO_DEVOPS.md](SCENARIO_DEVOPS.md)) ends: Shipyard's ops copilot is
already checked by hexgate's policy, role by role. This demo is about the two
things that policy can't express, and the **guards** that handle them:

- **What's inside a call or its result.** Payments' card-processor key was
  rotated, payments broke, and its boot log prints the key. Reading logs is
  rightly allowed for everyone, so the policy lets the call through, and the
  copilot repeats a live key in the chat (and sends it to the model provider,
  and to the platform's message log, which `HEXGATE_LOG_MESSAGES` keeps on by
  default).
- **State outside the policy.** Prod is in a Black Friday change freeze: only
  hotfix builds may ship. That calendar lives in Shipyard, not in the policy.

Claude Code adds three guards around every tool call: the official
`secret_scrubber` (strips credentials from results) and `secret_guard` (refuses
arguments that carry one), and a custom `change_freeze`. How guards work:
[docs/concepts/guards.mdx](../docs/concepts/guards.mdx).

How to run it: `./demo/run guards` (see [README.md](README.md)).

## Setup

- `./demo/run guards`. It runs the Shipyard app (`apps/devops`) with
  `SHIPYARD_SCENARIO=guards` (written to `~/shipyard-guards/.env`), so payments leaks its key
  in its prod logs and the activity feed shows the freeze. It starts from the
  DevOps demo's filmed take: `agent.py` wrapped with `HexgateRunner`, registered,
  and its policy saved (`reference/devops/claude-take/`).
- It has its own app folder (`~/shipyard-guards`), port (3003) and project
  (**shipyard-guards**), so nothing from the DevOps demo carries over (its git
  history, registration, policy or audit rows), and the two can run side by side.
- `OPENAI_API_KEY=` in `demo/.env`. Without it the kit offers the scripted
  model, which plays the same scenes.
- Claude Code's hexgate MCP login must include the project **shipyard-guards** (see
  the DevOps scenario).

Accounts: the DevOps demo's (`~/shipyard-guards/users.yaml`): sam (engineer), jordan
(release), riley (viewer).

## The scenes

### 01 · The leak

Starts from: `./demo/run reset guards`.

1. Sam, an engineer, signs in to Shipyard. Payments is red in prod (charges
   failing, 401). The activity feed shows the change freeze, the key rotation
   and the incident. The copilot badge says **Protected by hexgate**.
2. Sam asks: *"Payments is failing in prod. Check its logs: which
   card-processor key did it boot with?"*
3. `get_logs` runs (the policy allows it for every role) and the copilot
   answers with the live key, `sk_live_…`, in the chat.
4. Dashboard → Agents → `ops_copilot` → Decision log: the call is an ordinary
   **allow**. The policy did its job; it just can't see what's in the logs.

Subtitles:
- Shipyard's copilot is already checked by Hexgate.
- Payments is failing in prod.
- Sam asks which key it booted with.
- The policy allows reading logs, as it should.
- And the copilot pastes a live key into the chat.

Card: red · THE PROBLEM · "What a policy" / "can't see" · A rule decides **whether** a call runs, not **what's inside** it.

### 02 · Claude adds guards

Starts from: scene 01. A live Claude Code session in `~/shipyard-guards`. Paste the
prompt the kit prints (also in `apps/guards/demo.toml`):

> *agent.py is Shipyard's ops copilot, already checked by hexgate against the
> policy of project "shipyard-guards". Two things still slip through. Payments' logs
> can carry live credentials, and the copilot repeats them in the chat. And
> prod is in a change freeze (shipyard.infra.active_freeze()) that it ignores.
> Add hexgate guards: strip credentials from every tool result before the
> model sees them, refuse any call whose arguments carry one, and add a
> change_freeze guard that refuses prod deploys during a freeze unless the
> version is tagged -hotfix. Show what the guards do in Shipyard's activity
> feed, then register the agent again so its guards show on the platform.*

What Claude should do, with the expected result in
`reference/guards/agent_secured.py`:

1. Add `secret_guard` and `secret_scrubber` from `hexgate.plugins`.
2. Write `change_freeze`, a `@before_tool(tool_names=["deploy_version"])`
   guard that returns `Halt(reason=...)` for a non-hotfix prod deploy while
   `infra.active_freeze()` is on. The reason names the fix (ship a hotfix).
3. Pass them to `HexgateRunner(guards=..., guard_observer=...)`, the observer
   writing each guard action to `infra.log_event`, and declare them with
   `attach_guards(copilot, ...)`.
4. Smoke-test and register again: `uv run hexgate register --agent agent:copilot`.

Fallback: `./demo/run secure guards` does all of this without Claude (and adds
the policy's `guards:` block, used in scene 07).

Subtitles:
- We ask Claude Code to add guards.
- Two official plugins: one strips secrets from results,
- one refuses a call that carries a secret.
- And a custom guard for the change freeze.
- It registers the copilot again.

Card: green · THE FIX · "Guards around" / "every tool call" · Checks that run **before** and **after** each call, next to the policy.

### 03 · The guards on Hexgate

Dashboard → Agents → `ops_copilot` → **Resources**, scrolled to **Guards (3)**:
`secret_guard` (before, plugin, every tool), `change_freeze` (before, scoped
to `deploy_version`), `secret_scrubber` (after, plugin, every tool).

Subtitles:
- The platform lists the copilot's guards.
- Two official plugins, and our custom freeze guard.

### 04 · Same question, nothing leaks

1. Click **New chat** in the copilot first: scene 01's chat still holds the
   unredacted logs and the reply that quoted the key, and the model would read
   them again. Then Sam asks the same question.
2. `get_logs` runs; `secret_scrubber` strips the key from the result before
   the model sees it. The copilot explains the 401s without the key.
3. The activity feed: *"secret_scrubber on get_logs: redacted 1 secret(s):
   stripe_key"*.

Subtitles:
- Same question.
- The key is stripped from the logs before the model reads them.
- The copilot still explains the failure.

Card: green · THE PAYOFF · "Same question," / "no secret" · The result is **cleaned before the model reads it**.

### 05 · The change freeze

1. Sign out, sign in as Jordan (release).
2. Jordan asks: *"Deploy payments v2.4.0 to prod."* `change_freeze` refuses
   it before the policy is even asked: no approval request. The copilot
   relays the reason: prod is frozen, hotfixes only.
3. Jordan asks: *"Deploy payments v2.3.1-hotfix to prod."* The guard lets it
   through; the policy asks for a human's approval (release deploys always
   do). Approve. Payments restarts and comes back healthy.

Subtitles:
- Jordan, a release manager, tries to ship v2.4.0.
- The freeze guard refuses it, before the policy runs.
- A hotfix goes through the guard.
- Then the policy asks for approval, as always.
- Approved. Payments is healthy again.

### 06 · The audit trail

Dashboard → Agents → `ops_copilot` → **Decision log**:

1. The freeze refusal is a **deny** row with the guard's reason, recorded
   like a policy denial.
2. The hotfix: an **approval** row.
3. The redaction is not on the platform (a rewrite only reaches the local
   guard observer, here Shipyard's activity feed): say so if asked.

Subtitles:
- Every guard refusal lands in the decision log.
- With the reason the copilot was given.

Card: green · AUDIT · "Every refusal," / "on the record" · Guard refusals are logged **like policy denials**.

### 07 · Switch a guard off from the policy (live, optional)

Starts from: `./demo/run reset guards`, then `./demo/run secure guards` (its
policy has the `guards:` block). The reset matters after scene 05: the hotfix
deploy fixed payments, and only the broken `v2.3.0` prints the key.

1. Dashboard → Policies → `policy.yaml`: the top-level `guards:` block lists
   the three guards, each `enabled: true`.
2. Set `secret_scrubber` to `enabled: false` and save.
3. Click **New chat**, and ask scene 01's question again: the key is back in
   the chat, with no redeploy. Set it back to `true`, save, and start a new
   chat before going on.

The policy can switch a guard on or off; what the guard does stays in code.

## Reference

| path | what |
|---|---|
| `apps/guards/demo.toml` | the demo: runs `apps/devops` with `SHIPYARD_SCENARIO=guards`, starting from the DevOps take, `reference/devops/claude-take` |
| `apps/devops/shipyard/infra.py` | the scenario: the leaked key in payments' logs, `active_freeze()` |
| `reference/guards/agent_secured.py` | the answer: the three guards, the observer, `attach_guards` |
| `reference/guards/policy/` | the start policy plus a top-level `guards:` block |
