# HexaGate SDK — dev/test/build helpers.
#
# Most targets shell out to `uv`. The default flow assumes a uv-managed
# virtualenv (created by `make install-dev`). If you're driving uv with
# a pre-existing conda/micromamba environment, export the env path
# before invoking make:
#
#     export UV_PROJECT_ENVIRONMENT=$HOME/micromamba/envs/hexanlp-demo
#     make test
#
# `uv` picks up that variable and runs against your existing env
# instead of bootstrapping its own.

UV ?= uv run --active
TESTS ?= tests/

.DEFAULT_GOAL := help

# -------- Meta --------

.PHONY: help
help: ## Show this help
	@awk 'BEGIN{FS=":.*##"; printf "\nHexaGate SDK targets:\n\n"} /^[a-zA-Z0-9_.-]+:.*##/ { printf "  \033[36m%-22s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

# -------- Setup --------

.PHONY: install
install: ## Install runtime deps via uv (creates .venv if needed)
	uv sync

.PHONY: install-dev
install-dev: ## Install with dev extras (pytest, ruff) and evals (inspect-ai), as CI does
	uv sync --extra dev --extra evals

# -------- Dev loop --------

.PHONY: test
test: ## Run the full test suite quietly
	$(UV) pytest $(TESTS) -q

.PHONY: test-verbose
test-verbose: ## Run tests with -v output
	$(UV) pytest $(TESTS) -v

.PHONY: test-failed
test-failed: ## Re-run only the tests that failed last time
	$(UV) pytest $(TESTS) --lf -v

.PHONY: test-one
test-one: ## Run one test path: make test-one T=tests/security/test_bundle.py
	@test -n "$(T)" || (echo "Set T=<path>, e.g. make test-one T=tests/security/test_bundle.py" && exit 1)
	$(UV) pytest $(T) -v

.PHONY: framework-compat
framework-compat: ## Run the opt-in framework-compat probes on installed versions
	$(UV) pytest -m framework_compat tests/framework_compat/ -v

.PHONY: framework-matrix
framework-matrix: ## Run the framework-matrix driver: make framework-matrix ARGS="--dry-run"
	$(UV) python scripts/framework_matrix.py $(ARGS)

.PHONY: coverage
coverage: ## Run the SDK suite with branch coverage (terminal + xml for CI)
	# `uv run` without --active so pytest-cov resolves from the project's
	# .venv. If you drive uv with UV_PROJECT_ENVIRONMENT (micromamba etc.)
	# you'll need pytest-cov installed there too — `uv sync --extra dev`
	# against the same env.
	uv run pytest --cov --cov-report=xml --cov-report=term $(TESTS)

.PHONY: coverage-html
coverage-html: ## Coverage with a browsable HTML report under htmlcov/
	uv run pytest --cov --cov-report=html --cov-report=term $(TESTS)
	@echo "Open htmlcov/index.html in a browser."

.PHONY: lint
lint: ## Static check via ruff
	$(UV) ruff check hexgate tests evals platform/scripts platform/mcp platform/assistant

.PHONY: lint-fix
lint-fix: ## Apply ruff autofixes
	$(UV) ruff check --fix hexgate tests evals platform/scripts platform/mcp platform/assistant

.PHONY: fmt
fmt: ## Format with ruff (SDK + evals + platform/api + platform/scripts + platform/mcp + platform/assistant)
	$(UV) ruff format hexgate tests evals platform/api platform/scripts platform/mcp platform/assistant

.PHONY: fmt-check
fmt-check: ## Check formatting without writing changes
	$(UV) ruff format --check hexgate tests evals platform/api platform/scripts platform/mcp platform/assistant

.PHONY: check
check: lint fmt-check test ## Python CI parity: lint + fmt-check + test (no coverage overhead)

.PHONY: check-all
check-all: lint fmt-check coverage platform-api-check dashboard-lint dashboard-typecheck dashboard-fmt-check collector-check mcp-check assistant-check auth-test sdk-typescript-check nginx-check compose-check ## Full stack: lint + fmt + tests with coverage on all four surfaces, plus the MCP server's and the assistant's lint + tests, the auth service's typecheck + tests, the TypeScript SDK's check, the box's nginx includes and the deploy compose's secrets
	# Dashboard tests via the coverage script (vitest --coverage); same
	# entry point CI uses so a green `check-all` proves the surfaces
	# Codecov sees are the same surfaces a contributor saw locally.
	cd platform/dashboard && pnpm test:coverage

.PHONY: platform-api-check
platform-api-check: ## Lint + test (with coverage) on the platform API
	cd platform/api && uv run ruff check .
	cd platform/api && uv run pytest --cov --cov-report=xml --cov-report=term tests/

# -------- MCP server (platform/mcp, its own uv project) --------

.PHONY: mcp-run
mcp-run: ## Run the MCP server on :8080 against the platform API on localhost:8000
	cd platform/mcp && uv run python -m hexgate_mcp

.PHONY: mcp-test
mcp-test: ## Run the MCP server test suite
	cd platform/mcp && uv run pytest tests/

.PHONY: mcp-test-integration
mcp-test-integration: ## Login-to-save end to end: the platform API as a subprocess on SQLite, no ClickHouse (needs uv and opa)
	cd platform/mcp && uv run pytest -m integration

.PHONY: mcp-check
mcp-check: ## Lint + format check + test on the MCP server
	cd platform/mcp && uv run ruff check .
	cd platform/mcp && uv run ruff format --check .
	$(MAKE) mcp-test

# -------- Assistant (platform/assistant, its own uv project) --------

# The assistant's own login on local Postgres, with its own committed dev
# password (never the main one, even here). Override on the command line.
ASSISTANT_POSTGRES_HOST ?= localhost
ASSISTANT_POSTGRES_PORT ?= 5433
ASSISTANT_POSTGRES_PASSWORD ?= hexgate-assistant-dev-password

.PHONY: assistant-db-init
assistant-db-init: postgres-up ## Create the assistant's login and database on local Postgres (idempotent)
	@# The file the deploy stack's assistant-db-init runs; password via env.
	@HEXGATE_ASSISTANT_POSTGRES_PASSWORD='$(ASSISTANT_POSTGRES_PASSWORD)' \
		docker exec -i -e HEXGATE_ASSISTANT_POSTGRES_PASSWORD hexgate-postgres \
		psql -q -v ON_ERROR_STOP=1 -v service=assistant -U hexgate -d hexgate < platform/postgres/service_db.sql

.PHONY: assistant-run
assistant-run: assistant-db-init ## Run the assistant on :8090 against its database on local Postgres
	@cd platform/assistant && \
		HEXGATE_ASSISTANT_POSTGRES_HOST='$(ASSISTANT_POSTGRES_HOST)' \
		HEXGATE_ASSISTANT_POSTGRES_PORT='$(ASSISTANT_POSTGRES_PORT)' \
		HEXGATE_ASSISTANT_POSTGRES_PASSWORD='$(ASSISTANT_POSTGRES_PASSWORD)' \
		uv run python -m hexgate_assistant

.PHONY: assistant-test
assistant-test: ## Run the assistant test suite
	cd platform/assistant && uv run pytest tests/

.PHONY: assistant-check
assistant-check: ## Lint + format check + test on the assistant
	cd platform/assistant && uv run ruff check .
	cd platform/assistant && uv run ruff format --check .
	$(MAKE) assistant-test

# -------- Auth (platform/auth, its own npm project) --------

# Same shape as the assistant's: its own login on local Postgres, its own
# committed dev password. The service runs on the host on :3000, issuer
# http://localhost:3000/api/auth (Better Auth's base URL and the dashboard
# origin it trusts). AUTH_DEV_TRUSTED_ORIGINS adds a loopback IdP, e.g.
# http://localhost:38080; the service refuses it unless the issuer is loopback.
AUTH_POSTGRES_PASSWORD ?= hexgate-auth-dev-password
AUTH_ISSUER ?= http://localhost:3000/api/auth
AUTH_DEV_TRUSTED_ORIGINS ?=

# Reinstalls only when the lockfile changes; npm ci rewrites this file.
AUTH_DEPS := platform/auth/node_modules/.package-lock.json
$(AUTH_DEPS): platform/auth/package-lock.json
	cd platform/auth && npm ci --no-audit --no-fund --silent

.PHONY: auth-db-init
auth-db-init: postgres-up ## Create the auth service's login and database on local Postgres (idempotent)
	@HEXGATE_AUTH_POSTGRES_PASSWORD='$(AUTH_POSTGRES_PASSWORD)' \
		docker exec -i -e HEXGATE_AUTH_POSTGRES_PASSWORD hexgate-postgres \
		psql -q -v ON_ERROR_STOP=1 -v service=auth -U hexgate -d hexgate < platform/postgres/service_db.sql

.PHONY: auth-run
auth-run: auth-db-init $(AUTH_DEPS) ## Run the auth service on :3000 against its database on local Postgres
	@cd platform/auth && \
		HEXGATE_AUTH_DATABASE_URL='postgres://hexgate_auth@localhost:5433/hexgate_auth' \
		PGPASSWORD='$(AUTH_POSTGRES_PASSWORD)' \
		HEXGATE_AUTH_ISSUER='$(AUTH_ISSUER)' \
		HEXGATE_AUTH_SECRET=hexgate-auth-dev-secret-not-for-deploys \
		HEXGATE_AUTH_INTERNAL_TOKEN=hexgate-auth-dev-internal-token \
		HEXGATE_AUTH_DEV_TRUSTED_ORIGINS='$(AUTH_DEV_TRUSTED_ORIGINS)' \
		npm start

.PHONY: auth-test
auth-test: $(AUTH_DEPS) ## Typecheck + test the auth service (vitest on a real Postgres and Keycloak, needs Docker)
	cd platform/auth && npm run check
	cd platform/auth && npm test

.PHONY: sso-e2e
sso-e2e: $(AUTH_DEPS) ## Company sign-in end to end in a real browser: the built dashboard, platform-api, the auth service and two Keycloak realms (needs Docker, uv, pnpm); must pass before HEXGATE_SSO_ENABLED is set on a stage
	cd platform/dashboard && pnpm install --frozen-lockfile --silent && pnpm build
	cd platform/api && uv sync --frozen --group dev
	cd platform/auth && npx playwright-core install --only-shell chromium
	cd platform/auth && npm run e2e

# -------- TypeScript SDK (sdks/typescript, its own pnpm project) --------
#
# pnpm is pinned by the package's packageManager field (corepack picks it).
# The parity fixtures are committed; `make sdk-typescript-fixtures` rebuilds
# them with this repo's Python SDK after a change to the decision path.

# Reinstalls only when the lockfile changes; pnpm rewrites this file.
SDK_TS_DEPS := sdks/typescript/node_modules/.modules.yaml
$(SDK_TS_DEPS): sdks/typescript/pnpm-lock.yaml
	cd sdks/typescript && pnpm install --frozen-lockfile --silent

.PHONY: sdk-typescript-check
sdk-typescript-check: $(SDK_TS_DEPS) ## Typecheck, lint, test and build the TypeScript SDK, then smoke-test its dist
	cd sdks/typescript && pnpm check

.PHONY: sdk-typescript-fixtures
sdk-typescript-fixtures: $(SDK_TS_DEPS) ## Rebuild the TypeScript SDK's parity fixtures with this repo's Python SDK (needs opa)
	cd sdks/typescript && pnpm fixtures

# -------- Policy / M2 demo helpers --------

.PHONY: policy-build
policy-build: ## Compile examples/example_agent/policy.yaml to a bundle under /tmp/m2-bundle
	$(UV) hexgate policy build examples/example_agent/policy.yaml --out /tmp/m2-bundle

CASES ?= explicit_request/support_refund_cap
EPOCHS ?= 3
MODEL ?=
MAX_SANDBOXES ?= 4
TARGET ?=

# Log name: <created>_policy-writing_<model>-epoch-<n>-<target>-<commit>_<id>.eval.
# Inspect prefixes <created> and splits the name on "_" to list logs as
# <created>_<task>_<...>_<id>, so the middle part joins its fields with "-".
comma := ,
EVAL_LOG_MODEL = $(subst _,-,$(patsubst claude-%,%,$(or $(MODEL),default)))
EVAL_LOG_TARGET = $(subst _,-,$(subst /,-,$(subst $(comma),+,$(or $(TARGET),$(CASES),all))))
# Same commit and dirty test as Inspect's own `eval.revision` (`git rev-parse
# --short HEAD`, `git status --porcelain`), so the name and the header agree.
EVAL_LOG_COMMIT = $(shell git rev-parse --short HEAD)$(shell test -z "$$(git status --porcelain)" || echo -dirty)

.PHONY: policy-eval
policy-eval: ## Run the policy-writing eval with Claude Code in Docker: CASES=<id prefixes> (one case by default, every run bills the Claude subscription), EPOCHS=<n> (default 3), MODEL=<id> (Claude Code's --model, default the subscription's), MAX_SANDBOXES=<n> (default 4, an empty MAX_SANDBOXES= falls back to Inspect's default), TARGET=<name> (the log name's target, default CASES or `all`), needs CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`; results in `inspect view --log-dir evals/policy_writing/logs`
	INSPECT_EVAL_LOG_FILE_PATTERN='{task}_$(EVAL_LOG_MODEL)-epoch-$(EPOCHS)-$(EVAL_LOG_TARGET)-$(EVAL_LOG_COMMIT)_{id}' \
	$(UV) python -m inspect_ai eval evals/policy_writing/task.py --model none -T agent=claude \
	  -T cases=$(CASES) $(if $(MODEL),-T model=$(MODEL)) --epochs $(EPOCHS) --epochs-reducer mean,at_least_$(EPOCHS) \
	  $(if $(MAX_SANDBOXES),--max-sandboxes $(MAX_SANDBOXES)) --log-dir evals/policy_writing/logs

.PHONY: policy-eval-check
policy-eval-check: ## Run the policy-writing eval on our own answers (reference, wrong_answers, noop) for `inspect view --log-dir evals/policy_writing/logs`; asserts nothing, the pass/fail assertions live in tests/evals/test_task.py
	for agent in reference wrong_answers noop; do \
	  $(UV) python -m inspect_ai eval evals/policy_writing/task.py --model none -T agent=$$agent \
	    --log-dir evals/policy_writing/logs || exit 1; \
	done

.PHONY: policy-test-wasm
policy-test-wasm: ## Smoke a wasm-engine decision on the example policy
	$(UV) hexgate policy test examples/example_agent/policy.yaml \
	    --role default --tool web_search --args '{}' --engine wasm

.PHONY: demo-mcp
demo-mcp: ## Run the MCP-proxy demo (self-contained, no external services or LLM key)
	$(UV) python examples/mcp_demo.py

.PHONY: demo-gates
demo-gates: ## Open the gates showcase notebook (agent + MCP + policy; no LLM key). Local only — does NOT touch the Daytona snapshot.
	$(UV) --with marimo marimo edit deploy/gates-demo/notebook.py

.PHONY: demo-override
demo-override: ## Build a deny-everything bundle + chat with HEXGATE_LOCAL_POLICY set
	@echo "→ Writing a deny-everything override policy…"
	@printf 'version: 1\nroles:\n  default:\n    tools:\n      web_search: { mode: deny }\n      fetch: { mode: deny }\n' > /tmp/m2-deny-policy.yaml
	$(UV) hexgate policy build /tmp/m2-deny-policy.yaml --out /tmp/m2-deny-bundle
	@echo ""
	@echo "→ Starting chat with HEXGATE_LOCAL_POLICY=/tmp/m2-deny-bundle"
	@echo "  Try a prompt that would trigger web_search; expect a wasm-engine deny."
	@echo ""
	HEXGATE_LOCAL_POLICY=/tmp/m2-deny-bundle $(UV) hexgate chat --agent example_agent --approval-mode auto-deny

# -------- Platform infra (ClickHouse audit log) --------
#
# Docker Compose service definition lives in platform/docker-compose.yml.
# First `make clickhouse-up` on an empty volume runs the init scripts in
# platform/clickhouse/init/ and creates the policy_decision table.
# Subsequent schema changes don't auto-apply — run `make clickhouse-migrate`,
# which replays platform/clickhouse/migrations/*.sql in filename order and keeps
# your data. `make clickhouse-reset` wipes the volume and re-runs the init
# scripts; reach for it only when the migrations cannot get you there.

COMPOSE := docker compose -f platform/docker-compose.yml
# The container stays outside: clickhouse-cli execs with -it, the others with -i.
CLICKHOUSE_CLIENT := clickhouse-client --user hexgate --password hexgate-dev-password --database hexgate_audit

# `--wait` is load-bearing, not tidiness: every consumer below execs a
# clickhouse-client against the container on the next line, and `up -d` returns
# on container start, not on server ready — so without it a cold container
# fails with `Code: 210 ... Connection refused`, or, on an empty volume,
# `Database hexgate_audit doesn't exist` before the init scripts have run.
.PHONY: clickhouse-up
clickhouse-up: ## Start the local ClickHouse server and wait until healthy (creates schema on first run)
	$(COMPOSE) up -d --wait clickhouse

.PHONY: clickhouse-down
clickhouse-down: ## Stop ClickHouse (keeps the data volume)
	$(COMPOSE) stop clickhouse

.PHONY: clickhouse-logs
clickhouse-logs: ## Tail ClickHouse server logs
	$(COMPOSE) logs -f clickhouse

.PHONY: clickhouse-cli
clickhouse-cli: ## Open an interactive SQL shell against the local ClickHouse
	docker exec -it hexgate-clickhouse $(CLICKHOUSE_CLIENT)

# The local twin of `platform-migrate`'s ClickHouse half. Without it the only
# documented way to pick up a new table was clickhouse-reset, which wipes — so a
# developer whose volume predates a migration was nudged into destroying data.
.PHONY: clickhouse-migrate
clickhouse-migrate: clickhouse-up ## Replay platform/clickhouse/migrations/*.sql against local ClickHouse (idempotent)
	@for f in platform/clickhouse/migrations/*.sql; do \
		echo "applying $$f"; \
		docker exec -i hexgate-clickhouse $(CLICKHOUSE_CLIENT) \
			--multiquery < "$$f" || exit 1; \
	done

# The local twin of `platform-backfill`. A fresh volume never needs it: schema.sql
# creates the views before any row exists.
.PHONY: clickhouse-backfill
clickhouse-backfill: ## Run one backfill against local ClickHouse: make clickhouse-backfill FILE=0005_usage_minute
	@test -n "$(FILE)" || (echo "Set FILE=<name>, e.g. make clickhouse-backfill FILE=0005_usage_minute" && exit 1)
	$(COMPOSE) up -d --wait clickhouse
	docker exec -i hexgate-clickhouse $(CLICKHOUSE_CLIENT) \
		--multiquery < platform/clickhouse/backfills/$(FILE).sql

.PHONY: clickhouse-reset
clickhouse-reset: ## Wipe ONLY the ClickHouse data volume and re-run init scripts
	$(COMPOSE) rm -sf clickhouse
	-docker volume rm platform_clickhouse-data
	$(COMPOSE) up -d clickhouse

# -------- Platform infra (Postgres control-plane DB) --------
#
# Control-plane DB (service in platform/docker-compose.yml).

# DSN matching the postgres service (host port 5433, committed dev creds).
POSTGRES_DSN ?= postgresql+asyncpg://hexgate:hexgate-dev-password@localhost:5433/hexgate

.PHONY: postgres-up
postgres-up: ## Start local Postgres and wait until healthy
	$(COMPOSE) up -d --wait postgres

# The schema belongs to platform-api; anything else that reads the relational
# store (collector, enricher, integration tests) creates it through here so a
# fresh volume never surfaces as "no such table" on the first request.
.PHONY: postgres-init
postgres-init: postgres-up ## Create the platform-api tables on local Postgres (idempotent)
	@# `import hexgate_api.models` is load-bearing: it registers every table on
	@# SQLModel.metadata before create_all runs. Without it the metadata is
	@# empty and this silently creates NOTHING — the same reason the deploy
	@# stack's api-init one-shot imports it (docker-compose.deploy.yml).
	cd platform/api && DATABASE_URL=$(POSTGRES_DSN) uv run python -c \
		"import asyncio; import hexgate_api.models; from hexgate_api.core.db import init_db; asyncio.run(init_db())"
	@# create_all adds missing TABLES, never missing columns, so a volume that
	@# predates a column keeps 500ing at request time with no startup error.
	@# Every file here is idempotent (IF NOT EXISTS), so replaying the whole
	@# directory on each init is the cheapest honest local-dev migration story.
	@# Deployed stacks apply these by hand — see platform/DEPLOY.md section 6.
	@# `|| exit 1` is load-bearing: the whole loop is one shell invocation with no
	@# `set -e`, so without it a failing file is swallowed and make exits on the
	@# LAST iteration's status. Output stays quiet here — this runs on nearly every
	@# local workflow and is usually a no-op; the deploy path is the one that needs
	@# to show its work.
	for f in platform/postgres/migrations/*.sql; do \
		docker exec -i hexgate-postgres psql -v ON_ERROR_STOP=1 -U hexgate -d hexgate < "$$f" >/dev/null || exit 1; \
	done

.PHONY: postgres-stop
postgres-stop: ## Stop Postgres (keeps the data volume)
	$(COMPOSE) stop postgres

.PHONY: postgres-psql
postgres-psql: ## Open a psql shell against local Postgres
	docker exec -it hexgate-postgres psql -U hexgate -d hexgate

.PHONY: postgres-reset
postgres-reset: ## Wipe ONLY the Postgres data volume and restart
	$(COMPOSE) rm -sf postgres
	-docker volume rm platform_postgres-data
	$(COMPOSE) up -d --wait postgres

# -------- Platform infra (Redpanda — OTLP ingestion buffer) --------
#
# Single-node dev broker, Kafka-wire-protocol-compatible. Topics aren't
# auto-created on first boot — run `make redpanda-topics` once after
# `make redpanda-up`.

.PHONY: redpanda-up
redpanda-up: ## Start local Redpanda and wait until healthy
	$(COMPOSE) up -d --wait redpanda

.PHONY: redpanda-stop
redpanda-stop: ## Stop Redpanda (keeps the data volume)
	$(COMPOSE) stop redpanda

.PHONY: redpanda-topics
redpanda-topics: redpanda-up ## Create the hexgate.otlp.raw / hexgate.otlp.dlq topics (idempotent)
	docker cp platform/redpanda/init/create-topics.sh hexgate-redpanda:/tmp/create-topics.sh
	docker exec hexgate-redpanda bash /tmp/create-topics.sh

.PHONY: redpanda-list-topics
redpanda-list-topics: ## List topics on the local Redpanda broker
	docker exec hexgate-redpanda rpk topic list --brokers localhost:9092

.PHONY: redpanda-reset
redpanda-reset: ## Wipe ONLY the Redpanda data volume, restart, and recreate topics
	$(COMPOSE) rm -sf redpanda
	-docker volume rm platform_redpanda-data
	$(COMPOSE) up -d --wait redpanda
	$(MAKE) redpanda-topics

# -------- OTLP ingestion Collector (Go) --------
#
# platform/collector/builder-config.yaml is an ocb (OpenTelemetry
# Collector Builder) manifest — collector-generate regenerates the Go
# source + go.mod/go.sum from it (and compiles by default; ocb doesn't
# separate those two steps). Runs natively on the host for local dev,
# same convention as `make platform-api` — see platform/collector/config.yaml
# for why it points at localhost, not the redpanda:29092 container listener.
#
# The Biscuit auth extension under platform/collector/extension/ is its own Go
# module, wired in by builder-config.yaml's `replaces`, and the integration
# suite under platform/collector/integration/ is another. Nested modules are
# invisible to `./...` from platform/collector, so both get their own steps
# below.

COLLECTOR_BUILDER_VERSION := v0.167.0
COLLECTOR_EXT_BISCUITAUTH := platform/collector/extension/hexgatebiscuitauth
COLLECTOR_EXT_INTEGRATION := platform/collector/integration

.PHONY: collector-install-builder
collector-install-builder: ## One-time: install the ocb builder tool ($GOBIN)
	go install go.opentelemetry.io/collector/cmd/builder@$(COLLECTOR_BUILDER_VERSION)

.PHONY: collector-generate
collector-generate: ## Regenerate + compile the collector from builder-config.yaml
	cd platform/collector && builder --config=builder-config.yaml

.PHONY: collector-run
# The authenticator makes boot fatal without Postgres, the devtoken schema,
# and the root public key, so this target now provides the first two and
# checks for the third — the pre-auth collector booted on Redpanda alone.
collector-run: postgres-init redpanda-topics ## Run the collector binary against config.yaml
	@test -f platform/api/data/hexgate.pub \
		|| { echo "platform/api/data/hexgate.pub is missing — run 'make platform-api' once to generate the root keypair, or set HEXGATE_COLLECTOR_PUBLIC_KEY_FILE"; exit 1; }
	cd platform/collector && ./hexgate-collector --config=config.yaml

# Same Postgres as platform-api-pg: the resolver reads agent/agent_version
# there, and pointing the job at the SQLite fallback instead would resolve
# every agent_version_id to "" without an error.
.PHONY: enricher-run
enricher-run: postgres-init redpanda-topics clickhouse-up ## Run the span-enricher job (Redpanda → ClickHouse)
	cd platform/api && DATABASE_URL=$(POSTGRES_DSN) uv run python -m hexgate_api.jobs.enricher

.PHONY: collector-test
collector-test: ## Unit tests for the collector's own Go modules
	cd $(COLLECTOR_EXT_BISCUITAUTH) && go test -race ./...

# Opt-in, like the Python side's `pytest -m integration`: these drive the real
# binary against a real Postgres and Redpanda, so they are kept out of
# collector-check. The schema belongs to platform-api, so postgres-init creates
# it rather than the Go tests.
.PHONY: collector-test-integration
collector-test-integration: postgres-init redpanda-topics ## Collector integration tests (real Postgres + Redpanda)
	cd platform/collector && go build -o hexgate-collector ./...
	cd $(COLLECTOR_EXT_INTEGRATION) && go test -tags integration -count=1 ./...

.PHONY: collector-check
collector-check: ## Vet + test + build the collector, validate config.yaml (no ocb regeneration)
	cd $(COLLECTOR_EXT_BISCUITAUTH) && gofmt -l . | (! grep .)
	cd $(COLLECTOR_EXT_BISCUITAUTH) && go vet ./...
	cd $(COLLECTOR_EXT_BISCUITAUTH) && go test -race ./...
	cd $(COLLECTOR_EXT_INTEGRATION) && gofmt -l . | (! grep .)
	cd $(COLLECTOR_EXT_INTEGRATION) && go vet -tags integration ./...
	cd platform/collector && go vet ./...
	cd platform/collector && go build -o hexgate-collector ./...
	cd platform/collector && ./hexgate-collector validate --config=config.yaml
	# Only a REFUSED invalid pair proves the env values reached the config
	# struct, so a typo in either variable name fails here.
	cd platform/collector && HEXGATE_COLLECTOR_REVOCATION_POLL_INTERVAL=5s HEXGATE_COLLECTOR_REVOCATION_MAX_STALENESS=30m ./hexgate-collector validate --config=config.yaml
	cd platform/collector && (! HEXGATE_COLLECTOR_REVOCATION_POLL_INTERVAL=1m HEXGATE_COLLECTOR_REVOCATION_MAX_STALENESS=1s ./hexgate-collector validate --config=config.yaml >/dev/null 2>&1)

# -------- Platform API (FastAPI control plane) --------
#
# The platform API is a separate uv project under platform/api/ with its
# own pyproject.toml. We invoke uv from there directly so it uses the
# platform's venv, not the SDK's.

# WeasyPrint (the AI Act report renderer) binds to Pango, which uv cannot
# install: without it `import weasyprint` fails and the whole platform-api
# suite errors at collection. macOS: `brew install pango`, plus
# `brew install --cask font-liberation font-dejavu` so a local render uses the
# same faces the image does. Debian/Ubuntu: the apt list in
# platform/api/Dockerfile, which pins both the libraries and the fonts.
.PHONY: platform-api-install
platform-api-install: ## Install platform API deps (first time; needs Pango on the host, see above)
	cd platform/api && uv sync --group dev

.PHONY: platform-api
platform-api: ## Run the platform API dev server (FastAPI on :8000, SQLite)
	cd platform/api && uv run uvicorn hexgate_api.main:app --reload --port 8000

.PHONY: platform-api-pg
platform-api-pg: postgres-init ## Run the platform API against local Postgres (starts PG first)
	cd platform/api && DATABASE_URL=$(POSTGRES_DSN) uv run uvicorn hexgate_api.main:app --reload --port 8000

.PHONY: platform-api-test
platform-api-test: ## Run the platform API test suite
	cd platform/api && uv run pytest tests/

.PHONY: platform-api-test-integration
platform-api-test-integration: clickhouse-up ## Platform API integration tests (needs ClickHouse only, see .claude/skills/integration-tests)
	cd platform/api && uv run pytest -m integration

.PHONY: seed-audit
seed-audit: ## Seed ClickHouse with audit test data (anomaly detection)
	cd platform/api && uv run python ../scripts/seed_audit.py

.PHONY: seed-audit-clear
seed-audit-clear: ## Clear seeded audit test data
	cd platform/api && uv run python ../scripts/seed_audit.py --clear

# -------- Dashboard (Vite + React) --------
#
# Uses pnpm. `pnpm dev` runs Vite on :5173 and proxies /v1/* to :8000,
# so the dashboard needs the platform-api target running in another
# terminal.

.PHONY: dashboard-install
dashboard-install: ## Install dashboard JS deps (first time)
	cd platform/dashboard && pnpm install

.PHONY: dashboard
dashboard: ## Run the dashboard dev server (Vite on :5173)
	cd platform/dashboard && pnpm dev

.PHONY: dashboard-fmt
dashboard-fmt: ## Format dashboard TypeScript with prettier
	cd platform/dashboard && pnpm format

.PHONY: dashboard-fmt-check
dashboard-fmt-check: ## Check dashboard TypeScript formatting (prettier)
	cd platform/dashboard && pnpm format:check

.PHONY: dashboard-lint
dashboard-lint: ## Lint dashboard TypeScript with eslint
	cd platform/dashboard && pnpm lint

.PHONY: dashboard-typecheck
dashboard-typecheck: ## Typecheck dashboard TypeScript
	cd platform/dashboard && pnpm typecheck

# -------- Production deploy (build on target) --------
#
# STAGE selects the env: project hexgate-<stage> + platform/.env.<stage>, each an
# isolated stack. Defaults to staging so prod must be named explicitly. Ports come
# from HEXGATE_HTTP_PORT in the env file. The second and third env files hold
# the policy assistant's and the auth service's secrets (DEPLOY.md section 3). platform/scripts/lib/stage.sh repeats this
# command line; keep the two in step. Full runbook: platform/DEPLOY.md.
STAGE ?= staging
DEPLOY_COMPOSE = docker compose -p hexgate-$(STAGE) --env-file platform/.env.$(STAGE) --env-file platform/.env.$(STAGE).assistant --env-file platform/.env.$(STAGE).auth -f platform/docker-compose.deploy.yml

.PHONY: nginx-check
nginx-check: ## nginx -t on the box's per-stage includes (platform/nginx), and prod/staging drift (needs nginx)
	bash platform/nginx/check.sh

.PHONY: compose-check
compose-check: ## The assistant's and auth's secrets reach only their services in the deploy compose (needs docker compose, jq)
	bash platform/scripts/compose-secrets-check.sh

# The env files are pulled from Scaleway (secrets /hexgate/<stage>,
# /hexgate/<stage>-assistant and /hexgate/<stage>-auth), not hand-copied.
.PHONY: platform-env-pull
platform-env-pull: ## Pull platform/.env.<stage>, .env.<stage>.assistant and .env.<stage>.auth from Scaleway: make platform-env-pull STAGE=prod
	@bash platform/scripts/env-secret.sh $(STAGE)
	@bash platform/scripts/env-split-check.sh platform/.env.$(STAGE)

# Auto-pull only a missing env file; an existing one is left untouched
# (`make platform-env-pull` to force a refresh). A secret that cannot be
# pulled stops the target here.
.PHONY: _require-stage-env
_require-stage-env:
	@test -f platform/.env.$(STAGE) || bash platform/scripts/env-secret.sh $(STAGE) main
	@test -f platform/.env.$(STAGE).assistant || bash platform/scripts/env-secret.sh $(STAGE) assistant
	@test -f platform/.env.$(STAGE).auth || bash platform/scripts/env-secret.sh $(STAGE) auth

# The targets that start or change containers also refuse an assistant or
# auth secret in the main file, where the api would load it, before the upgrade stops
# anything. platform-down and platform-logs do not: an operator must be able
# to stop the stack or read its logs without first fixing a secret.
.PHONY: _require-stage-env-split
_require-stage-env-split: _require-stage-env
	@bash platform/scripts/env-split-check.sh platform/.env.$(STAGE)

# The two writers whose sessions hold the locks platform-migrate needs.
# collector and redpanda are deliberately absent: they stay up so OTLP keeps
# buffering through the window, and neither holds a session idle in a
# transaction on the tables being altered.
DEPLOY_WRITERS = api enricher

# A target rather than a raw compose line in the runbook. This is the FIRST
# command of every upgrade, and its prerequisite _require-stage-env is the only
# thing that pulls a missing .env.<stage>, .env.<stage>.assistant or
# .env.<stage>.auth — a
# hand-written `docker compose --env-file` here dies
# with `couldn't find env file` before platform-migrate would have fetched it.
.PHONY: platform-stop-writers
platform-stop-writers: _require-stage-env-split ## Stop api + enricher ahead of a migrate: make platform-stop-writers STAGE=prod
	$(DEPLOY_COMPOSE) stop $(DEPLOY_WRITERS)

# Runs BEFORE platform-up on any release that adds a column: init_db() is
# create_all, which never alters an existing table, and the collector's snapshot
# query selects the new column — so new images against an unmigrated database
# take OTLP ingest down. Every file is idempotent, so replaying the whole
# directory is a no-op when there is nothing new. See platform/DEPLOY.md § 6.
#
# Unconditional, including a first-ever deploy: every Postgres file guards each
# table it touches with to_regclass and skips with a NOTICE when create_all has
# not built it yet. That used to be "upgrades only, skip it there" -- an
# operating procedure that depended on the operator knowing how far behind a
# stage was, and the reason prod stopped on `relation "policy_file" does not
# exist`. It is a property of the files now.
# The ClickHouse files are IF NOT EXISTS throughout, so replaying the whole
# directory on every upgrade is a no-op once applied; a table the API or
# enricher checks at boot (core.clickhouse.verify_all) must exist BEFORE
# platform-up recreates their containers, or both crash-loop.
#
# The two stores are applied independently: a Postgres failure is reported but
# does NOT skip ClickHouse, and the run ends with a per-store summary plus a
# nonzero exit if either did not complete. Postgres DDL runs under a 10s
# lock_timeout, so stop `api` and `enricher` first (keep `collector` and
# `redpanda` up, so OTLP keeps buffering) or expect the run to give up.
.PHONY: platform-migrate
platform-migrate: _require-stage-env-split ## Apply platform/{postgres,clickhouse}/migrations/*.sql to a deploy stack: make platform-migrate STAGE=prod
	$(DEPLOY_COMPOSE) up -d --wait postgres clickhouse
	@bash platform/scripts/migrate.sh $(STAGE)

# One-time backfills (platform/clickhouse/backfills/), run with the writers
# stopped, between platform-migrate and platform-up on the release that ships
# them. Not part of platform-migrate: a backfill is not safe to replay blindly.
# Refuses while a writer runs: a row it inserts during the scan is counted by
# the views and by the backfill, for good. `ps` without -a lists only running
# (and restarting) containers.
.PHONY: platform-backfill
platform-backfill: _require-stage-env-split ## One-time backfill, writers stopped: make platform-backfill STAGE=prod FILE=0005_usage_minute
	@test -n "$(FILE)" || (echo "Set FILE=<name>, e.g. make platform-backfill STAGE=prod FILE=0005_usage_minute" && exit 1)
	@running="$$($(DEPLOY_COMPOSE) ps --services $(DEPLOY_WRITERS))" || exit 1; \
		test -z "$$running" || (echo "Refusing to backfill while these writers run:" $$running "-- make platform-stop-writers STAGE=$(STAGE) first" && exit 1)
	$(DEPLOY_COMPOSE) up -d --wait clickhouse
	@bash platform/scripts/backfill.sh $(STAGE) platform/clickhouse/backfills/$(FILE).sql

.PHONY: platform-up
platform-up: _require-stage-env-split ## Build + (re)start a deploy stack: make platform-up STAGE=prod (default staging)
	@# Run first, one after the other, so a failure stops here, before any
	@# container is replaced. `up` then starts both one-shots again, together;
	@# service_db.sql takes an advisory lock so they cannot fail each other.
	$(DEPLOY_COMPOSE) run --rm assistant-db-init
	$(DEPLOY_COMPOSE) run --rm auth-db-init
	$(DEPLOY_COMPOSE) up -d --build

.PHONY: platform-down
platform-down: _require-stage-env ## Stop a deploy stack, keeps volumes: make platform-down STAGE=prod
	$(DEPLOY_COMPOSE) down

.PHONY: platform-logs
platform-logs: _require-stage-env ## Tail a deploy stack's logs: make platform-logs STAGE=prod
	$(DEPLOY_COMPOSE) logs -f

# Post-deploy check, run from anywhere with network access to the stage (a
# laptop, not necessarily the box): sends one of every event type through the
# SDK's OTLP sender and reads them back via the dashboard API. Covers the
# pipeline from the sender onward (proxy → collector → redpanda → enricher →
# clickhouse → read API); it runs no agent, so enforcer/adapter behaviour is
# out of scope — that's `pytest -m integration` against a local stack. Needs
# HEXGATE_API_KEY minted on that stage, plus HEXGATE_SMOKE_EMAIL/_PASSWORD (a
# dashboard login there, project admin — the ban read is admin-gated) for the
# read-back; without those it prints the ClickHouse queries to run on the box
# instead. Stage → origin below; set HEXGATE_API_URL to target anything else (a
# local stack, a new hostname). Unlike its siblings this target has no
# _require-stage-env dep — it needs no env file, just network access — so it
# guards the stage itself: an unknown STAGE would expand SMOKE_URL_ to empty,
# and the SDK reads an empty HEXGATE_API_URL as unset and falls back to the
# prod default, i.e. a typo would smoke-test production.
SMOKE_URL_prod    = https://app.hexgate.ai
SMOKE_URL_staging = https://app.staging.hexgate.ai
.PHONY: platform-smoke
platform-smoke: ## OTLP pipeline smoke test of a live stage, sender → ClickHouse (no agent): make platform-smoke STAGE=prod (needs HEXGATE_API_KEY)
	@test -n "$${HEXGATE_API_URL:-$(SMOKE_URL_$(STAGE))}" || { \
	  echo "unknown STAGE '$(STAGE)': add a SMOKE_URL_$(STAGE) line, or set HEXGATE_API_URL"; \
	  exit 1; }
	HEXGATE_API_URL=$${HEXGATE_API_URL:-$(SMOKE_URL_$(STAGE))} $(UV) python platform/scripts/otlp_smoke.py

# -------- SDK → platform bridge --------

# Make's rule parser treats colons specially, so a positional
# `make serve examples.foo:bar` won't work — the colon makes Make
# read it as a target+prerequisite. Two clean ways to pick a
# different agent:
#
#   make serve AGENT_SPEC=examples.foo:bar        # variable form
#   uv run hexgate serve examples.foo:bar         # skip make entirely
#
# Bare `make serve` defaults to the customer_bot demo for the
# hexgate-canonical workflow.
AGENT_SPEC ?= examples.customer_bot:agent

.PHONY: serve
serve: ## Run `hexgate serve` on the customer_bot demo (override with AGENT_SPEC=)
# Reads HEXGATE_API_KEY from the repo-root .env at startup. Uvicorn-style spec —
# the agent name + tools come from the loaded object, no env vars to
# keep in sync.
	$(UV) hexgate serve $(AGENT_SPEC)

# -------- Full platform demo (multi-terminal) --------

.PHONY: demo-platform
demo-platform: ## Print the multi-terminal recipe for running the full platform locally
	@echo ""
	@echo "Platform — five terminals at the repo root (docs: internals/development.md):"
	@echo ""
	@echo "  Terminal 1 — FastAPI backend on Postgres (NOT platform-api: the collector"
	@echo "               checks key revocation in Postgres, SQLite-minted keys get 401):"
	@echo "      make platform-api-pg"
	@echo ""
	@echo "  Terminal 2 — OTLP collector on :4318 (starts Redpanda + topics):"
	@echo "      make collector-run"
	@echo ""
	@echo "  Terminal 3 — span-enricher, Redpanda -> ClickHouse (starts ClickHouse):"
	@echo "      make enricher-run"
	@echo ""
	@echo "  Terminal 4 — dashboard (Vite + React, http://localhost:5173):"
	@echo "      make dashboard"
	@echo ""
	@echo "  Terminal 5 — your local agent bridged to the platform:"
	@echo "      1. Open  http://localhost:5173/tokens  and mint a dev token"
	@echo "      2. Add to the repo-root .env:"
	@echo "             HEXGATE_API_KEY=fty_live_..."
	@echo "             HEXGATE_API_URL=http://localhost:8000"
	@echo "             HEXGATE_OTLP_ENDPOINT=http://localhost:4318/v1/traces   # no proxy locally"
	@echo "      3. make serve  (or: hexgate serve <your.module:agent>)"
	@echo ""
	@echo "Then chat at  http://localhost:5173/playground  — decisions appear on the"
	@echo "audit page a few seconds later. Without terminals 2-3 the agent runs but"
	@echo "its audit spans 404 against the API and are lost."
	@echo ""
	@echo "First-time setup (run once):"
	@echo "      make platform-api-install"
	@echo "      make dashboard-install"
	@echo "      cd platform/collector && go build -o hexgate-collector ."
	@echo ""

# -------- Bundled notebook demo (one process locally / per-container on Modal) --------
#
# Unlike `demo-platform` (3 terminals, manual login + token), this bundles the
# whole thing into one process: the API serves the built dashboard same-origin,
# auto-seeds + auto-logs-in, and a marimo notebook owns `hexgate serve`. The
# visitor brings their own OpenAI key (BYOK). This is also what runs per visitor
# in the public demo (a Daytona sandbox). See deploy/README.md.

.PHONY: demo-notebook-build
demo-notebook-build: platform-api-install dashboard-install ## One-time setup for `make demo-notebook` (deps + marimo + dashboard build)
	uv pip install --python platform/api/.venv marimo
	cd platform/dashboard && pnpm build

.PHONY: demo-notebook
demo-notebook: ## Run the bundled BYOK demo locally (one process). Open http://localhost:2718
	PATH="$(CURDIR)/platform/api/.venv/bin:$$PATH" \
	  HEXGATE_DEMO=1 HEXGATE_COOKIE_SECURE=0 \
	  python deploy/boot.py

# A one-process platform showcase: wipe the demo's own SQLite world for a clean
# run, then boot platform + dashboard + the notebook's live agent (boot.py).
# $(1) = db stem under platform/api/, $(2) = the HEXGATE_NOTEBOOK value.
define run-showcase
	rm -f platform/api/$(1).db platform/api/$(1).db-wal platform/api/$(1).db-shm
	PATH="$(CURDIR)/platform/api/.venv/bin:$$PATH" \
	  DATABASE_URL="sqlite+aiosqlite:///$(CURDIR)/platform/api/$(1).db" \
	  HEXGATE_DEMO=1 HEXGATE_COOKIE_SECURE=0 HEXGATE_SEED_AGENTS=skip \
	  HEXGATE_NOTEBOOK="$(2)" \
	  python deploy/boot.py
endef

.PHONY: demo-support
demo-support: ## Run the compose support-bot showcase — platform + dashboard + live agent in one process. Open http://localhost:2718
	$(call run-showcase,demo,deploy/compose_support_demo.py)

.PHONY: demo-guards
demo-guards: ## Guarded-agent platform demo (BYOK): flip a plugin on/off live. Open http://localhost:2718
	$(call run-showcase,demo-guards,$(CURDIR)/deploy/guards-demo/notebook.py)

.PHONY: demo-devops
demo-devops: ## Run the 3-level DevOps showcase (developer -> release_lead -> deploy_bot) -- platform + dashboard + live agent. Open http://localhost:2718
	$(call run-showcase,demo-devops,deploy/devops_demo.py)

.PHONY: demo-smoke
demo-smoke: ## Smoke-test the bundled demo with a mock LLM (no real key)
	cd platform/api && uv run python "$(CURDIR)/deploy/smoke_test.py"

# -------- Package --------

.PHONY: build
build: ## Build sdist + wheel into dist/
	uv build

.PHONY: clean
clean: ## Remove build artifacts and caches
	rm -rf build/ dist/ *.egg-info .pytest_cache .ruff_cache
	find . -type d -name __pycache__ -prune -exec rm -rf {} +
