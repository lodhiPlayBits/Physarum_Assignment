"""
E6 tests: real MCP JSON-RPC over the real streamable-HTTP app (Starlette TestClient), real RS256 JWTs.
Fakes only at the edges: the billing API transport and the credential broker (shared with J2).
"""
from __future__ import annotations

import json
import os
import sys
import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from starlette.testclient import TestClient

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "j2"))
from invoice_mcp_server import JwtVerifier, build_server  # noqa: E402
from invoice_tool import InvoiceTool, Response  # noqa: E402
from test_invoice_tool import SECRET, FakeBroker, FakeTransport, MemoryStore, invoice  # noqa: E402

ISSUER = "https://cognito-idp.eu-west-1.amazonaws.com/pool-1"
AUDIENCE = "invoice-mcp"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
GOOD_ID = "inv_AbCdEf123456"


def token(key=KEY, **overrides) -> str:
    claims = {"sub": "u-1", "iss": ISSUER, "aud": AUDIENCE, "exp": int(time.time()) + 300,
              "scope": "invoices:read", "custom:tenant_id": "t-A", "client_id": "chat-app"}
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, key, algorithm="RS256")


@pytest.fixture
def env():
    transport = FakeTransport(invoice())
    store = MemoryStore()
    tool = InvoiceTool("https://billing.internal.example", FakeBroker(), transport, store)
    verifier = JwtVerifier(lambda _t: KEY.public_key(), ISSUER, AUDIENCE)
    app = build_server(tool, verifier, ISSUER, "https://mcp.internal.example/invoices").streamable_http_app()
    with TestClient(app, base_url="https://mcp.internal.example") as client:
        yield client, transport, store


def rpc(client, method, params=None, bearer=None, rid=1):
    headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    return client.post("/mcp", headers=headers, content=json.dumps(
        {"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}}))


def call(client, args, bearer):
    return rpc(client, "tools/call", {"name": "get_invoice", "arguments": args}, bearer)


# --- Authentication: every MCP request carries a valid user token for this server --------------------

@pytest.mark.parametrize("bad", [
    None,                                                    # no token
    "not-a-jwt",
    token(key=OTHER_KEY),                                    # wrong signature
    token(aud="retrieval-gateway"),                          # token for another service
    token(iss="https://evil.example"),
    token(exp=int(time.time()) - 10),                        # expired
    token(scope="invoices:write"),                           # missing the read scope
    token(**{"custom:tenant_id": None}),                     # no tenant claim
])
def test_requests_without_a_valid_token_get_401_and_never_reach_the_tool(env, bad):
    client, transport, _ = env
    r = call(client, {"invoice_id": GOOD_ID}, bad)
    assert r.status_code == 401
    assert transport.calls == []


def test_requests_for_another_host_are_refused(env):
    client, transport, _ = env
    r = client.post("/mcp", headers={"Host": "attacker.example", "Authorization": f"Bearer {token()}",
                                     "Accept": "application/json, text/event-stream", "Content-Type": "application/json"},
                    content=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}))
    assert r.status_code in (400, 421) and transport.calls == []


def test_health_is_open_and_says_nothing(env):
    client, *_ = env
    r = client.get("/health")
    assert r.status_code == 200 and r.json() == {"status": "ok"}


# --- The tool itself -------------------------------------------------------------------------------

def test_only_one_tool_and_it_is_marked_read_only(env):
    client, *_ = env
    tools = rpc(client, "tools/list", bearer=token()).json()["result"]["tools"]
    assert [t["name"] for t in tools] == ["get_invoice"]
    ann = tools[0]["annotations"]
    assert ann["readOnlyHint"] is True and ann["destructiveHint"] is False and ann["idempotentHint"] is True
    assert set(tools[0]["inputSchema"]["properties"]) == {"invoice_id"}  # no tenant, user or URL argument


def test_valid_call_returns_only_allowlisted_fields_for_the_tokens_tenant(env):
    client, transport, store = env
    r = call(client, {"invoice_id": GOOD_ID}, token()).json()["result"]
    assert r["isError"] is False
    data = r["structuredContent"]
    assert data == {"invoice_id": GOOD_ID, "status": "open", "amount_minor": "5000", "currency": "EUR"}
    assert transport.calls[0][0].endswith(f"/v1/tenants/t-A/invoices/{GOOD_ID}")
    assert store.items[0]["user_id"] == "u-1" and SECRET not in json.dumps(store.items)


def test_tenant_argument_from_the_model_is_ignored_tenant_comes_from_token(env):
    client, transport, _ = env
    call(client, {"invoice_id": GOOD_ID, "tenant_id": "t-B"}, token())
    assert all("/tenants/t-A/" in url for url, _ in transport.calls)


def test_other_tenants_invoice_is_not_found(env):
    client, transport, _ = env
    transport.response = invoice(tenant="t-B")
    r = call(client, {"invoice_id": GOOD_ID}, token()).json()["result"]
    assert r["isError"] is True and "invoice not found" in json.dumps(r) and "t-B" not in json.dumps(r)


def test_ssrf_id_is_refused_without_an_upstream_call(env):
    client, transport, _ = env
    r = call(client, {"invoice_id": "http://169.254.169.254/latest/meta-data"}, token()).json()["result"]
    assert r["isError"] is True
    assert transport.calls == []


def test_upstream_failure_reaches_the_model_as_a_generic_message(env):
    client, transport, _ = env
    transport.response = Response(500, {"trace": f"Bearer {SECRET} at billing.internal.example:8443"})
    r = call(client, {"invoice_id": GOOD_ID}, token()).json()["result"]
    text = json.dumps(r)
    assert r["isError"] is True and "billing service unavailable" in text
    assert SECRET not in text and "8443" not in text and "Bearer" not in text
