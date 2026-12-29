"""platform-api for the end-to-end suite, with DNS answered from a file.

The fixture companies' domains are under .example, which has no DNS. Only the
TXT lookup is replaced: claiming and verifying a domain run as in production.
The file, at E2E_TXT_RECORDS, maps a record name to its values.
"""

import json
import os
from pathlib import Path

import uvicorn

from hexgate_api.features.sso import dns


async def txt_records(name: str) -> list[str]:
    path = Path(os.environ["E2E_TXT_RECORDS"])
    return json.loads(path.read_text()).get(name, [])


dns.txt_records = txt_records

if __name__ == "__main__":
    port = int(os.environ["E2E_API_PORT"])
    uvicorn.run("hexgate_api.main:app", host="127.0.0.1", port=port)
