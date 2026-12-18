"""Domain claims on the connection PUT, and their DNS verification."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

import dns.exception
import dns.resolver
import pytest
import pytest_asyncio
from sqlmodel import select

from hexgate_api.features.orgs.service import create_org
from hexgate_api.features.sso import dns as sso_dns
from hexgate_api.features.sso import domains
from hexgate_api.constants import ROLE_OWNER
from hexgate_api.models import (
    as_utc,
    OrganizationMember,
    SsoConnection,
    SsoDomain,
    User,
    utcnow,
)
from hexgate_api.settings import get_settings
from tests.features.sso.conftest import (
    ADMIN_ID,
    ISSUER,
    ORIGIN,
    OWNER_ID,
    as_user,
    domain_rows,
    put_sso,
)

OTHER_OWNER_ID = "00000000-0000-0000-0000-0000000005b1"
SECOND_OWNER_ID = "00000000-0000-0000-0000-0000000005a4"
# Another org's domain, and ours: the same, our child of theirs, our parent.
RELATED = [
    ("acme.example", "acme.example"),
    ("acme.example", "eu.acme.example"),
    ("eu.acme.example", "acme.example"),
]


@pytest_asyncio.fixture
async def other_conn(factory) -> str:
    """Another org's connection, with no domains yet."""
    async with factory() as session:
        session.add(User(id=OTHER_OWNER_ID, email="owner@globex.example"))
        await session.commit()
        org = await create_org(
            session,
            name="globex",
            slug="globex",
            owner_user_id=OTHER_OWNER_ID,
            created_by_user_id=OTHER_OWNER_ID,
        )
        conn = SsoConnection(
            org_id=org.id,
            provider_id="sso_globexglobex",
            protocol="oidc",
            issuer=ISSUER,
            issuer_key="0" * 16,
            client_id="globex",
        )
        session.add(conn)
        await session.commit()
        return conn.id


async def _claim(factory, conn_id, domain, *, verified=False):
    async with factory() as session:
        session.add(
            SsoDomain(
                connection_id=conn_id,
                domain=domain,
                verification_token=f"token-{domain}",
                verified_at=utcnow() if verified else None,
            )
        )
        await session.commit()


async def _set(factory, domain: str, **fields) -> SsoDomain:
    """Change this test's one claim on ``domain`` in place."""
    async with factory() as session:
        row = (
            await session.exec(select(SsoDomain).where(SsoDomain.domain == domain))
        ).one()
        for name, value in fields.items():
            setattr(row, name, value)
        session.add(row)
        await session.commit()
        return row


async def _claims(factory) -> dict[tuple[str, str], SsoDomain]:
    return {(row.connection_id, row.domain): row for row in await domain_rows(factory)}


async def _own_conn_id(factory) -> str:
    async with factory() as session:
        return (
            await session.exec(
                select(SsoConnection.id).where(SsoConnection.org_id == factory.org_id)
            )
        ).one()


# --- normalisation ---------------------------------------------------------


def test_normalise_happy_path():
    assert domains.normalise(" Bücher.Example. ") == "xn--bcher-kva.example"


def test_when_trailing_full_stop_is_ideographic_then_stripped():
    assert domains.normalise("a.com。") == "a.com"


@pytest.mark.parametrize(
    "raw",
    [
        "com",
        "co.uk",
        "github.io",
        "localhost",
        "hexgate.ai",
        "eu.hexgate.ai",
        "a_b.example",
        "a%.example",
        "",
        "..",
        ".",
        "a.com..",
        "a..com",
        "hexgate.ai。",
        "eu.hexgate.ai。",
        ("a" * 60 + ".") * 5 + "example",
    ],
)
def test_when_domain_not_claimable_then_refused(raw):
    with pytest.raises(domains.DomainNotAllowed):
        domains.normalise(raw)


def test_when_domain_listed_twice_then_kept_once():
    assert domains.normalise_all(["Acme.Example", "acme.example.", "b.example"]) == [
        "acme.example",
        "b.example",
    ]


def test_self_and_parents_stops_at_the_registrable_domain():
    assert domains._self_and_parents("x.eu.acme.co.uk") == [
        "x.eu.acme.co.uk",
        "eu.acme.co.uk",
        "acme.co.uk",
    ]


# --- PUT -------------------------------------------------------------------


@pytest.mark.parametrize("raw", ["co.uk", "hexgate.ai", "a_b.example"])
async def test_when_put_names_an_unclaimable_domain_then_422(
    client, url, auth, idp, factory, raw
):
    response = put_sso(client, url, domains=["acme.example", raw])

    assert response.status_code == 422
    assert response.json()["detail"] == {
        "code": "sso_domain_not_allowed",
        "domain": raw,
    }
    assert await _claims(factory) == {}
    # Refused before discovery: no request to the issuer, none to auth.
    assert idp.requests == []
    assert auth.calls("PUT") == []


async def test_when_put_lists_fifty_domains_then_accepted(client, url, factory):
    response = put_sso(client, url, domains=[f"d{i}.example" for i in range(50)])

    assert response.status_code == 200, response.text
    assert len(await _claims(factory)) == 50


async def test_when_put_lists_fifty_one_domains_then_422_before_any_work(
    client, url, auth, idp, factory
):
    # Not even normalised: an unclaimable entry would otherwise answer first.
    names = ["com"] + [f"d{i}.example" for i in range(50)]

    response = put_sso(client, url, domains=names)

    assert response.status_code == 422
    assert response.json()["detail"] == {"code": "sso_too_many_domains"}
    assert await _claims(factory) == {}
    assert idp.requests == []
    assert auth.requests == []


async def test_when_put_omits_domains_then_422_and_nothing_touched(
    client, url, auth, factory
):
    put_sso(client, url, domains=["acme.example"])
    [before] = (await _claims(factory)).values()
    payload = {"issuer": ISSUER, "client_id": "hexgate"}

    response = client.put(url, json=payload, headers=as_user(OWNER_ID, **ORIGIN))

    assert response.status_code == 422
    [after] = (await _claims(factory)).values()
    assert (after.domain, after.verification_token) == (
        "acme.example",
        before.verification_token,
    )
    assert len(auth.calls("PUT")) == 1


async def test_when_put_sends_no_domains_then_all_removed(client, url, factory):
    put_sso(client, url, domains=["acme.example"])

    assert put_sso(client, url, domains=[]).status_code == 200
    assert await _claims(factory) == {}


async def test_when_another_org_claims_unverified_then_put_not_blocked(
    client, url, factory, other_conn
):
    await _claim(factory, other_conn, "acme.example")

    response = put_sso(client, url, domains=["acme.example"])

    assert response.status_code == 200, response.text
    own = await _own_conn_id(factory)
    assert set(await _claims(factory)) == {
        (other_conn, "acme.example"),
        (own, "acme.example"),
    }


@pytest.mark.parametrize(("theirs", "ours"), RELATED)
async def test_when_another_org_verified_domain_parent_or_child_then_409(
    client, url, auth, factory, other_conn, theirs, ours
):
    await _claim(factory, other_conn, theirs, verified=True)

    response = put_sso(client, url, domains=["free.example", ours])

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "sso_domain_taken", "domain": ours}
    assert set(await _claims(factory)) == {(other_conn, theirs)}
    assert auth.calls("PUT") == []


@pytest.mark.parametrize("theirs", ["xacme.example", "acme.example.org"])
async def test_when_another_org_verified_a_lookalike_then_put_not_blocked(
    client, url, factory, other_conn, theirs
):
    await _claim(factory, other_conn, theirs, verified=True)

    assert put_sso(client, url, domains=["acme.example"]).status_code == 200


async def test_when_own_org_verified_a_parent_then_child_claim_allowed(
    client, url, factory
):
    put_sso(client, url, domains=["acme.example"])
    await _set(factory, "acme.example", verified_at=utcnow())

    response = put_sso(client, url, domains=["acme.example", "eu.acme.example"])

    assert response.status_code == 200, response.text


async def test_when_put_keeps_a_domain_then_token_verified_at_and_claimer_kept(
    client, url, factory
):
    put_sso(client, url, domains=["acme.example", "old.example"])
    row = await _set(factory, "acme.example", verified_at=utcnow())
    before = (await _claims(factory))[(row.connection_id, "acme.example")]
    async with factory() as session:
        session.add(User(id=SECOND_OWNER_ID, email="second@acme.example"))
        session.add(
            OrganizationMember(
                user_id=SECOND_OWNER_ID, org_id=factory.org_id, role=ROLE_OWNER
            )
        )
        await session.commit()

    response = put_sso(
        client, url, user_id=SECOND_OWNER_ID, domains=["acme.example", "new.example"]
    )

    assert response.status_code == 200, response.text
    after = await _claims(factory)
    assert {domain for _, domain in after} == {"acme.example", "new.example"}
    kept = after[(row.connection_id, "acme.example")]
    assert kept.verification_token == before.verification_token
    assert kept.verified_at == before.verified_at
    assert kept.created_by_user_id == OWNER_ID
    added = after[(row.connection_id, "new.example")]
    assert added.created_by_user_id == SECOND_OWNER_ID
    assert response.json()["domains"][0]["verified_at"] is not None


@pytest.mark.parametrize("mode", ["down", 500])
async def test_when_auth_unavailable_then_no_domain_rows_committed(
    client, url, auth, factory, mode
):
    put_sso(client, url, domains=["acme.example"])
    [first] = (await _claims(factory)).values()
    auth.mode = mode

    response = put_sso(client, url, domains=["other.example"])

    assert response.status_code == 503
    [kept] = (await _claims(factory)).values()
    assert (kept.domain, kept.verification_token) == (
        "acme.example",
        first.verification_token,
    )


async def test_when_auth_unavailable_on_create_then_no_domain_rows(
    client, url, auth, factory
):
    auth.mode = "down"

    assert put_sso(client, url, domains=["acme.example"]).status_code == 503
    assert await _claims(factory) == {}


async def test_when_secret_required_then_no_domain_rows(client, url, factory):
    response = put_sso(client, url, client_secret=None, domains=["acme.example"])

    assert response.json()["detail"] == {"code": "sso_secret_required"}
    assert await _claims(factory) == {}


async def test_when_auth_wants_the_secret_again_then_no_domain_rows(
    client, url, auth, factory
):
    put_sso(client, url, domains=["acme.example"])
    auth.providers.clear()  # auth's database was rebuilt

    response = put_sso(client, url, client_secret=None, domains=["new.example"])

    assert response.json()["detail"] == {"code": "sso_secret_required"}
    assert {domain for _, domain in await _claims(factory)} == {"acme.example"}


async def test_get_sso_lists_domains_with_their_txt_record(client, url, factory):
    put_sso(client, url, domains=["b.example", "a.example"])

    body = client.get(url, headers=as_user(OWNER_ID)).json()

    claims = await _claims(factory)
    conn_id = await _own_conn_id(factory)
    assert body["domains"] == [
        {
            "domain": d,
            "txt_name": f"_hexgate-verification.{d}",
            "txt_value": "hexgate-verification="
            + claims[(conn_id, d)].verification_token,
            "verified_at": None,
        }
        for d in ("a.example", "b.example")
    ]


async def test_when_connection_deleted_then_its_domains_deleted(
    client, url, factory, other_conn
):
    await _claim(factory, other_conn, "globex.example")
    put_sso(client, url, domains=["acme.example"])

    assert client.delete(url, headers=as_user(OWNER_ID, **ORIGIN)).status_code == 204

    assert set(await _claims(factory)) == {(other_conn, "globex.example")}


# --- verify ----------------------------------------------------------------


@dataclass
class FakeDns:
    # name -> TXT values; a name missing here has no record.
    records: dict[str, list[str]] = field(default_factory=dict)
    lookups: list[str] = field(default_factory=list)

    async def txt_records(self, name: str) -> list[str]:
        self.lookups.append(name)
        return self.records.get(name, [])


@pytest.fixture
def txt(monkeypatch) -> FakeDns:
    fake = FakeDns()
    monkeypatch.setattr(sso_dns, "txt_records", fake.txt_records)
    return fake


def _verify(client, url, domain, user_id=OWNER_ID, **headers):
    return client.post(
        f"{url}/domains/{domain}/verify",
        headers=as_user(user_id, **{**ORIGIN, **headers}),
    )


async def _publish(factory, txt, domain):
    conn_id = await _own_conn_id(factory)
    token = (await _claims(factory))[(conn_id, domain)].verification_token
    txt.records[f"_hexgate-verification.{domain}"] = [
        "v=spf1 -all",
        f"hexgate-verification={token}",
    ]


async def test_verify_sso_domain_happy_path(client, url, factory, txt):
    put_sso(client, url, domains=["acme.example"])
    await _publish(factory, txt, "acme.example")

    response = _verify(client, url, "acme.example")

    assert response.status_code == 200, response.text
    [row] = (await _claims(factory)).values()
    assert row.verified_at is not None
    assert row.verified_by_user_id == OWNER_ID
    assert set(response.json()) == {"verified_at"}
    get = client.get(url, headers=as_user(OWNER_ID)).json()
    assert get["domains"][0]["verified_at"] is not None


async def test_when_verify_names_the_domain_unnormalised_then_found(
    client, url, factory, txt
):
    put_sso(client, url, domains=["bücher.example"])
    await _publish(factory, txt, "xn--bcher-kva.example")

    assert _verify(client, url, "Bücher.Example.").status_code == 200


@pytest.mark.parametrize("record", [None, "hexgate-verification=wrong"])
async def test_when_txt_absent_or_wrong_then_409(client, url, factory, txt, record):
    put_sso(client, url, domains=["acme.example"])
    if record:
        txt.records["_hexgate-verification.acme.example"] = [record]

    response = _verify(client, url, "acme.example")

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "sso_txt_not_found"}
    [row] = (await _claims(factory)).values()
    assert (row.verified_at, row.verified_by_user_id) == (None, None)


async def test_when_token_published_on_another_name_then_409(client, url, factory, txt):
    put_sso(client, url, domains=["acme.example", "eu.acme.example"])
    await _publish(factory, txt, "eu.acme.example")
    txt.records["_hexgate-verification.acme.example"] = txt.records.pop(
        "_hexgate-verification.eu.acme.example"
    )

    assert _verify(client, url, "acme.example").status_code == 409


async def test_when_verified_then_other_orgs_unverified_related_claims_evicted(
    client, url, factory, txt, other_conn
):
    for domain in ("acme.example", "eu.acme.example", "xacme.example", "a.example"):
        await _claim(factory, other_conn, domain)
    put_sso(client, url, domains=["acme.example", "eu.acme.example"])
    await _publish(factory, txt, "acme.example")

    assert _verify(client, url, "acme.example").status_code == 200

    own = await _own_conn_id(factory)
    assert set(await _claims(factory)) == {
        (own, "acme.example"),
        (own, "eu.acme.example"),
        (other_conn, "xacme.example"),
        (other_conn, "a.example"),
    }


async def test_when_child_verified_then_other_orgs_parent_claim_evicted(
    client, url, factory, txt, other_conn
):
    await _claim(factory, other_conn, "acme.example")
    put_sso(client, url, domains=["eu.acme.example"])
    await _publish(factory, txt, "eu.acme.example")

    assert _verify(client, url, "eu.acme.example").status_code == 200

    assert (other_conn, "acme.example") not in await _claims(factory)


@pytest.mark.parametrize(("theirs", "ours"), RELATED)
async def test_when_another_org_verified_first_then_verify_409(
    client, url, factory, txt, other_conn, theirs, ours
):
    put_sso(client, url, domains=[ours])
    await _claim(factory, other_conn, theirs, verified=True)
    await _publish(factory, txt, ours)

    response = _verify(client, url, ours)

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "sso_domain_taken", "domain": ours}
    own = await _own_conn_id(factory)
    assert (await _claims(factory))[(own, ours)].verified_at is None


async def test_when_already_verified_then_200_without_a_lookup(
    client, url, factory, txt
):
    put_sso(client, url, domains=["acme.example"])
    await _publish(factory, txt, "acme.example")
    first = _verify(client, url, "acme.example").json()
    txt.lookups.clear()

    response = _verify(client, url, "acme.example")

    assert response.json() == first
    assert txt.lookups == []


@pytest.mark.parametrize("domain", ["other.example", "com"])
async def test_when_domain_not_claimed_then_404(client, url, factory, txt, domain):
    put_sso(client, url, domains=["acme.example"])

    response = _verify(client, url, domain)

    assert response.status_code == 404
    assert response.json()["detail"] == {"code": "sso_domain_not_claimed"}


async def test_when_another_orgs_claim_only_then_404(
    client, url, factory, txt, other_conn
):
    await _claim(factory, other_conn, "globex.example")
    put_sso(client, url, domains=["acme.example"])
    txt.records["_hexgate-verification.globex.example"] = [
        "hexgate-verification=token-globex.example"
    ]

    assert _verify(client, url, "globex.example").status_code == 404


async def test_when_looking_up_txt_then_no_transaction_held(
    client, url, factory, monkeypatch
):
    """The lookup may take seconds; it must not hold a pooled DB connection."""
    put_sso(client, url, domains=["acme.example"])
    [claim] = (await _claims(factory)).values()
    held = []
    async with factory() as session:

        async def txt_records(name: str) -> list[str]:
            held.append(session.in_transaction())
            return [f"hexgate-verification={claim.verification_token}"]

        monkeypatch.setattr(sso_dns, "txt_records", txt_records)
        conn = await session.get(SsoConnection, claim.connection_id)

        await domains.verify_domain(session, conn, "acme.example", OWNER_ID)

    assert held == [False]


@pytest.mark.parametrize("reclaimed", [False, True])
async def test_when_claim_removed_during_lookup_then_not_claimed(
    client, url, factory, monkeypatch, reclaimed
):
    """The owner's PUT drops the domain (and maybe re-adds it) mid-lookup."""
    put_sso(client, url, domains=["acme.example"])
    [claim] = (await _claims(factory)).values()

    async def txt_records(name: str) -> list[str]:
        async with factory() as other:
            await other.delete(await other.get(SsoDomain, claim.id))
            await other.commit()
        if reclaimed:
            await _claim(factory, claim.connection_id, "acme.example")
        return [f"hexgate-verification={claim.verification_token}"]

    monkeypatch.setattr(sso_dns, "txt_records", txt_records)
    async with factory() as session:
        conn = await session.get(SsoConnection, claim.connection_id)
        with pytest.raises(domains.DomainNotClaimed):
            await domains.verify_domain(session, conn, "acme.example", OWNER_ID)

    rows = list((await _claims(factory)).values())
    assert [row.verified_at for row in rows] == ([None] if reclaimed else [])


async def test_when_same_org_verified_during_lookup_then_its_time_returned(
    client, url, factory, monkeypatch
):
    """A second click on Verify while the first one's lookup runs."""
    put_sso(client, url, domains=["acme.example"])
    [claim] = (await _claims(factory)).values()
    first = utcnow() - timedelta(seconds=5)

    async def txt_records(name: str) -> list[str]:
        await _set(factory, "acme.example", verified_at=first)
        return [f"hexgate-verification={claim.verification_token}"]

    monkeypatch.setattr(sso_dns, "txt_records", txt_records)
    async with factory() as session:
        conn = await session.get(SsoConnection, claim.connection_id)
        result = await domains.verify_domain(session, conn, "acme.example", OWNER_ID)

    assert as_utc(result) == first
    [row] = (await _claims(factory)).values()
    assert as_utc(row.verified_at) == first


async def test_when_claim_is_old_then_verify_still_succeeds(client, url, factory, txt):
    put_sso(client, url, domains=["acme.example"])
    await _publish(factory, txt, "acme.example")
    await _set(factory, "acme.example", claimed_at=utcnow() - timedelta(days=30))

    assert _verify(client, url, "acme.example").status_code == 200
    [row] = (await _claims(factory)).values()
    assert row.verified_at is not None


async def test_when_no_connection_then_verify_404(client, url, txt):
    response = _verify(client, url, "acme.example")

    assert response.status_code == 404
    assert response.json()["detail"] == {"code": "sso_not_configured"}


async def test_when_verify_by_admin_then_403(client, url, factory, txt):
    put_sso(client, url, domains=["acme.example"])
    await _publish(factory, txt, "acme.example")

    assert _verify(client, url, "acme.example", user_id=ADMIN_ID).status_code == 403
    [row] = (await _claims(factory)).values()
    assert row.verified_at is None


async def test_when_verify_without_dashboard_origin_then_403(client, url, factory, txt):
    put_sso(client, url, domains=["acme.example"])
    await _publish(factory, txt, "acme.example")

    response = _verify(client, url, "acme.example", Origin="https://evil.example")

    assert response.status_code == 403


async def test_when_sso_disabled_then_verify_404(client, url, factory, monkeypatch):
    monkeypatch.setenv("HEXGATE_SSO_ENABLED", "0")
    get_settings.cache_clear()

    assert _verify(client, url, "acme.example").status_code == 404


# --- the TXT lookup ----------------------------------------------------------


class _Rdata:
    def __init__(self, *strings: bytes):
        self.strings = strings


async def test_txt_records_happy_path(monkeypatch):
    async def resolve(name, rdtype, lifetime):
        assert (name, rdtype) == ("_hexgate-verification.acme.example", "TXT")
        return [_Rdata(b"hexgate-verification=", b"abc"), _Rdata(b"v=spf1")]

    monkeypatch.setattr(sso_dns.dns.asyncresolver, "resolve", resolve)

    assert await sso_dns.txt_records("_hexgate-verification.acme.example") == [
        "hexgate-verification=abc",
        "v=spf1",
    ]


@pytest.mark.parametrize(
    "error", [dns.resolver.NXDOMAIN, dns.resolver.NoAnswer, dns.exception.Timeout]
)
async def test_when_lookup_fails_then_no_records(monkeypatch, error):
    async def resolve(name, rdtype, lifetime):
        raise error()

    monkeypatch.setattr(sso_dns.dns.asyncresolver, "resolve", resolve)

    assert await sso_dns.txt_records("_hexgate-verification.acme.example") == []
