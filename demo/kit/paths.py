from pathlib import Path

DEMO = Path(__file__).resolve().parent.parent
REPO = DEMO.parent
RUN = DEMO / ".run"          # logs, pids, build stamps (gitignored)
TOOLS = DEMO / ".tools"      # node, go, uv, opa installed by demo/run (gitignored)
APPS = DEMO / "apps"
REFERENCE = DEMO / "reference"
ENV_FILE = DEMO / ".env"     # OPENAI_API_KEY for every demo

API_PORT = 8000
MCP_PORT = 8080
COLLECTOR_PORT = 4318
API = f"http://localhost:{API_PORT}"
# Loopback, like ASSISTANT_URL: "localhost" may try ::1 first.
COLLECTOR_URL = f"http://127.0.0.1:{COLLECTOR_PORT}"
OTLP_TRACES_URL = f"{COLLECTOR_URL}/v1/traces"
POSTGRES_DSN = "postgresql+asyncpg://hexgate:hexgate-dev-password@localhost:5433/hexgate"

ASSISTANT_PORT = 8090  # fixed in platform/assistant/hexgate_assistant/settings.py
# Loopback: the assistant binds 127.0.0.1 only, and "localhost" may try ::1 first.
ASSISTANT_URL = f"http://127.0.0.1:{ASSISTANT_PORT}"
ASSISTANT_HEALTH = f"{ASSISTANT_URL}/v1/assistant/health"
# Token iss/aud: the API mints with these, the assistant and the MCP server check them.
PUBLIC_URL = API
ASSISTANT_RESOURCE_URL = f"http://localhost:{ASSISTANT_PORT}/v1/assistant"
MCP_RESOURCE_URL = f"http://localhost:{MCP_PORT}/mcp"
# The assistant's own login: the committed dev password (Makefile), never a stage secret.
ASSISTANT_POSTGRES_HOST = "localhost"
ASSISTANT_POSTGRES_PORT = 5433
ASSISTANT_POSTGRES_PASSWORD = "hexgate-assistant-dev-password"
ASSISTANT_DB = "hexgate_assistant"
# The user /v1/demo-login signs in: DEFAULT_USER_ID, platform/api/hexgate_api/constants.py.
DEMO_USER_ID = "00000000-0000-0000-0000-000000000002"
