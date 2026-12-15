"""The DNS TXT lookup behind domain verification, one function tests replace."""

from __future__ import annotations

import dns.asyncresolver
import dns.exception

LIFETIME_SECONDS = 5.0


async def txt_records(name: str) -> list[str]:
    """The TXT values at ``name``, each record's strings joined; [] on any failure.

    A missing name, a timeout and a broken resolver all read as "no record":
    the owner sees the record was not found and tries again.
    """
    try:
        answer = await dns.asyncresolver.resolve(name, "TXT", lifetime=LIFETIME_SECONDS)
    except dns.exception.DNSException:
        return []
    return [b"".join(r.strings).decode("utf-8", "replace") for r in answer]
