"""
J2 tests. The fakes sit at the network and credential edges (what the tool sends and receives); the
validation, scoping, logging and storage logic under test is the real code.
"""
from __future__ import annotations

import json
import logging
import time

import pytest

from invoice_tool import (
    Caller, Credential, InvalidInput, InvoiceTool, NotFound, Response, UpstreamError, set_verified_caller,
)

SECRET = "eyJ.secret-access-token.sig"
GOOD_ID = "inv_AbCdEf123456"


class FakeBroker:
    def __init__(self, ttl_s: float = 120) -> None:
        self.calls: list[tuple[Caller, str, str]] = []
        self.ttl_s = ttl_s

    def credential_for(self, caller: Caller, audience: str, scope: str) -> Credential:
        self.calls.append((caller, audience, scope))
        return Credential(token=SECRET, expires_at=time.time() + self.ttl_s, reference=f"vault:{audience}/{caller.user_id}")


class FakeTransport:
    def __init__(self, response: Response) -> None:
        self.response = response
        self.calls: list[tuple[str, dict[str, str]]] = []

    def get(self, url: str, headers: dict[str, str], timeout_s: float) -> Response:
        self.calls.append((url, dict(headers)))
        return self.response


class MemoryStore:
    def __init__(self) -> None:
        self.items: list[dict] = []

    def put(self, item: dict) -> None:
        self.items.append(item)


def invoice(tenant: str = "t-A") -> Response:
    return Response(200, {"invoice_id": GOOD_ID, "tenant_id": tenant, "status": "open",
                          "amount_minor": "5000", "currency": "EUR", "internal_note": "do not leak"})


@pytest.fixture
def caller():
    token = set_verified_caller(Caller(user_id="u-1", tenant_id="t-A"))
    yield
    from invoice_tool import _caller
    _caller.reset(token)


def make(response: Response, broker: FakeBroker | None = None):
    broker = broker or FakeBroker()
    transport = FakeTransport(response)
    store = MemoryStore()
    return InvoiceTool("https://billing.internal.example", broker, transport, store), broker, transport, store


# 1. SSRF: model input never reaches the URL unless it is a plain invoice ID ----------------------------

@pytest.mark.parametrize("bad", [
    "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "../admin",
    "inv_123456789012/../../admin",
    "inv_AbCdEf123456@evil.com",
    "inv_AbCdEf123456?redirect=https://evil.com",
    "inv_%2e%2e%2fadmin",
    "inv_AbCdEf123456\n",
    "",
    None,
])
def test_ssrf_inputs_are_rejected_before_any_request(caller, bad):
    tool, broker, transport, store = make(invoice())
    with pytest.raises(InvalidInput):
        tool.get_invoice("task-1", bad)
    assert transport.calls == [] and broker.calls == [] and store.items == []


def test_url_is_fixed_origin_and_tenant_comes_from_identity(caller):
    tool, broker, transport, _ = make(invoice())
    tool.get_invoice("task-1", GOOD_ID)
    (url, _headers), = transport.calls
    assert url == f"https://billing.internal.example/v1/tenants/t-A/invoices/{GOOD_ID}"
    assert broker.calls == [(Caller("u-1", "t-A"), "billing-api", "invoices:read")]


@pytest.mark.parametrize("base", ["http://billing.internal.example", "https://billing.internal.example/v1?x=1", "https://"])
def test_base_url_must_be_a_bare_https_origin(base):
    with pytest.raises(ValueError):
        InvoiceTool(base, FakeBroker(), FakeTransport(invoice()), MemoryStore())


def test_redirect_is_an_error_not_followed(caller):
    tool, _, transport, _ = make(Response(302, {"location": "https://evil.com"}))
    with pytest.raises(UpstreamError):
        tool.get_invoice("task-1", GOOD_ID)
    assert len(transport.calls) == 1


# 2. Cross-tenant: another tenant's invoice is a 404, and nothing leaks ---------------------------------

def test_invoice_of_another_tenant_is_not_found(caller):
    tool, _, _, store = make(invoice(tenant="t-B"))
    with pytest.raises(NotFound):
        tool.get_invoice("task-1", GOOD_ID)
    assert store.items == []


@pytest.mark.parametrize("status", [403, 404])
def test_forbidden_and_missing_look_the_same(caller, status):
    tool, *_ = make(Response(status, {}))
    with pytest.raises(NotFound):
        tool.get_invoice("task-1", GOOD_ID)


def test_tenant_cannot_be_supplied_by_the_model(caller):
    tool, *_ = make(invoice())
    with pytest.raises(TypeError):
        tool.get_invoice("task-1", GOOD_ID, tenant_id="t-B")  # type: ignore[call-arg]


def test_no_verified_identity_fails_closed():
    tool, _, transport, _ = make(invoice())
    with pytest.raises(PermissionError):
        tool.get_invoice("task-1", GOOD_ID)
    assert transport.calls == []


def test_only_allowlisted_fields_reach_the_model(caller):
    tool, *_ = make(invoice())
    out = tool.get_invoice("task-1", GOOD_ID)
    assert "internal_note" not in out and "tenant_id" not in out
    assert out["amount_minor"] == "5000"


# 3. Logs: a failure logs what happened, never the credential -------------------------------------------

def test_failure_logs_contain_no_authorization_or_token(caller, caplog):
    caplog.set_level(logging.DEBUG)
    tool, *_ = make(Response(500, {"echo": f"Bearer {SECRET}"}))
    with pytest.raises(UpstreamError) as err:
        tool.get_invoice("task-1", GOOD_ID)
    text = caplog.text + str(err.value)
    assert "invoice_upstream_error" in text and "status=500" in text
    assert SECRET not in text and "Bearer" not in text and "Authorization" not in text


def test_credential_repr_hides_the_token():
    assert SECRET not in repr(Credential(token=SECRET, expires_at=0, reference="vault:x"))


def test_long_lived_credentials_are_refused(caller):
    tool, _, transport, _ = make(invoice(), broker=FakeBroker(ttl_s=3600))
    with pytest.raises(UpstreamError):
        tool.get_invoice("task-1", GOOD_ID)
    assert transport.calls == []


# 4. Task record: a reference to the credential, never the credential -----------------------------------

def test_task_record_holds_no_token(caller):
    tool, _, transport, store = make(invoice())
    tool.get_invoice("task-1", GOOD_ID)
    (record,) = store.items
    dumped = json.dumps(record)
    assert SECRET not in dumped
    assert not {"token", "access_token", "authorization", "api_key"} & {k.lower() for k in record}
    assert record["credential_ref"] == "vault:billing-api/u-1"
    assert transport.calls[0][1] == {"Authorization": f"Bearer {SECRET}"}  # the token was used, just not kept
