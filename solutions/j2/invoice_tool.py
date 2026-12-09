"""
J2: secure rewrite of the tool that called an internal API on the model's behalf.

The original: built the API URL from a model-supplied value, used a shared admin key from a .env file in
the repo, stored the user's token in the task record, and logged request headers on failure.

This version, problem by problem (numbers match the table in update3.md):
  1 URL from model input   -> fixed https base URL from config; the model supplies only an invoice ID that
                              must match INVOICE_ID_RE; path segments are URL-encoded; no redirects; timeout.
  2 shared admin key        -> a short-lived credential minted per call for this user, tenant, audience
                              and scope (token exchange or a vault such as AgentCore Identity).
  3 key in .env in the repo -> no static key exists in code or config; the broker reads Secrets Manager.
  4 token in the task record-> the record holds a reference to the credential, never a token.
  5 headers logged          -> logs are built from an allowlist of fields; a filter redacts as a backstop.
  6 response not scoped     -> tenant comes from the verified identity, the response's tenant is checked,
                              and only allowlisted fields go back to the model.
Identity follows agentic-platform's caller_identity.py: read the verified caller from the request
context, never from tool arguments, and fail closed.
"""
from __future__ import annotations

import contextvars
import logging
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol

logger = logging.getLogger("tools.get_invoice")

INVOICE_ID_RE = re.compile(r"^inv_[A-Za-z0-9]{12}$")
AUDIENCE = "billing-api"
SCOPE = "invoices:read"
MAX_CREDENTIAL_TTL_S = 300
RETURNED_FIELDS = ("invoice_id", "status", "amount_minor", "currency", "due_date")


# --- Identity: the caller_identity.py pattern -------------------------------------------------------

@dataclass(frozen=True)
class Caller:
    user_id: str
    tenant_id: str


_caller: contextvars.ContextVar[Caller | None] = contextvars.ContextVar("caller", default=None)


def set_verified_caller(caller: Caller) -> contextvars.Token:
    """Called by the auth middleware after it has verified the JWT (signature, issuer, audience)."""
    return _caller.set(caller)


def get_caller() -> Caller:
    """The verified caller of this request. Fails closed: no identity, no call."""
    caller = _caller.get()
    if caller is None or not caller.user_id or not caller.tenant_id:
        raise PermissionError("an authenticated user with a tenant is required")
    return caller


# --- Errors -------------------------------------------------------------------------------------------

class InvalidInput(ValueError):
    """The model supplied something that is not an invoice ID. No request was made."""


class NotFound(LookupError):
    """Unknown, or belongs to another tenant. Same error for both, so existence isn't revealed."""


class UpstreamError(RuntimeError):
    """The billing API failed. The message carries no request details."""


# --- Boundaries: injected so tests use fakes at the network edge, not inside the logic ---------------

@dataclass(frozen=True)
class Credential:
    token: str = field(repr=False)  # never printed, even by repr()
    expires_at: float
    reference: str                  # what may be stored or logged, e.g. "vault:billing-api/u-1"


class CredentialBroker(Protocol):
    def credential_for(self, caller: Caller, audience: str, scope: str) -> Credential: ...


@dataclass(frozen=True)
class Response:
    status: int
    body: Mapping[str, Any]


class Transport(Protocol):
    def get(self, url: str, headers: Mapping[str, str], timeout_s: float) -> Response: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None  # a redirect would carry Authorization to another host


class UrllibTransport:
    """Production transport: no redirects, explicit timeout."""

    def __init__(self) -> None:
        self._opener = urllib.request.build_opener(_NoRedirect)

    def get(self, url: str, headers: Mapping[str, str], timeout_s: float) -> Response:
        import json
        req = urllib.request.Request(url, headers=dict(headers), method="GET")
        try:
            with self._opener.open(req, timeout=timeout_s) as resp:
                return Response(resp.status, json.loads(resp.read() or b"{}"))
        except urllib.error.HTTPError as err:
            return Response(err.code, {})


# --- Logging: allowlist, plus a redacting filter as a backstop ---------------------------------------

_SECRETISH = re.compile(r"(?i)(authorization|bearer\s+\S+|x-api-key|token=\S+)")


class RedactFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = _SECRETISH.sub("[REDACTED]", record.getMessage())  # format first, then redact
        record.args = ()
        return True


logger.addFilter(RedactFilter())


def _log(level: int, event: str, **fields: Any) -> None:
    allowed = {k: fields[k] for k in ("status", "host", "path", "tenant_id", "user_id", "invoice_id", "request_id") if k in fields}
    logger.log(level, "%s %s", event, " ".join(f"{k}={v}" for k, v in sorted(allowed.items())))


# --- The tool -----------------------------------------------------------------------------------------

class InvoiceTool:
    def __init__(self, base_url: str, broker: CredentialBroker, transport: Transport, task_store: Any,
                 timeout_s: float = 5.0) -> None:
        parsed = urllib.parse.urlsplit(base_url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.path not in ("", "/") or parsed.query:
            raise ValueError("base_url must be a bare https origin from config")
        self._base = f"https://{parsed.netloc}"
        self._host = parsed.hostname
        self._broker = broker
        self._transport = transport
        self._store = task_store
        self._timeout_s = timeout_s

    def get_invoice(self, task_id: str, invoice_id: str) -> dict[str, Any]:
        """Tool entry point. The model controls only `invoice_id`; `task_id` comes from the runtime."""
        caller = get_caller()
        if not isinstance(invoice_id, str) or not INVOICE_ID_RE.fullmatch(invoice_id):
            raise InvalidInput("invoice_id must look like inv_ followed by 12 letters or digits")

        path = "/v1/tenants/{t}/invoices/{i}".format(
            t=urllib.parse.quote(caller.tenant_id, safe=""), i=urllib.parse.quote(invoice_id, safe=""))
        cred = self._broker.credential_for(caller, AUDIENCE, SCOPE)
        if cred.expires_at - time.time() > MAX_CREDENTIAL_TTL_S:
            raise UpstreamError("credential lifetime too long; refusing")

        log_fields = dict(host=self._host, path="/v1/tenants/{tenant}/invoices/{id}",
                          tenant_id=caller.tenant_id, user_id=caller.user_id, invoice_id=invoice_id)
        resp = self._transport.get(self._base + path, {"Authorization": f"Bearer {cred.token}"}, self._timeout_s)

        if resp.status in (403, 404) or (resp.status == 200 and resp.body.get("tenant_id") != caller.tenant_id):
            _log(logging.INFO, "invoice_not_found", status=resp.status, **log_fields)
            raise NotFound(invoice_id)
        if resp.status != 200:  # includes 3xx: redirects are never followed
            _log(logging.WARNING, "invoice_upstream_error", status=resp.status, **log_fields)
            raise UpstreamError(f"billing API returned {resp.status}")

        self._store.put({  # what the task record keeps: who, what, which credential. Never the credential.
            "task_id": task_id, "tool": "get_invoice", "invoice_id": invoice_id,
            "tenant_id": caller.tenant_id, "user_id": caller.user_id, "credential_ref": cred.reference,
        })
        _log(logging.INFO, "invoice_read", status=200, **log_fields)
        return {k: resp.body[k] for k in RETURNED_FIELDS if k in resp.body}
