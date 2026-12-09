"""
E6: a read-only MCP tool, get_invoice, for the agentic platform.

Shaped like the platform's deployed MCP server (src/agentic_platform/mcp_server/bedrock_kb_mcp_server/server.py,
FastMCP), with what that server lacks:
  - it authenticates every request: the KB server has no auth and sits behind an internal ALB on plain HTTP
    (k8s/helm/charts/mcp-server/templates/ingress.yaml:10-19);
  - the tenant comes from the verified token, never from tool arguments;
  - errors returned to the model are generic: the KB server returns str(e) (server.py:94) and logs the raw query (:58);
  - it runs streamable HTTP for real: the KB server's Dockerfile CMD passes no transport, so server.py:112
    defaults to stdio, and it has no /health route, while the chart probes :8080/health.
The tool body is J2's InvoiceTool (fixed origin, validated ID, short-lived scoped credential, allowlisted
fields and logs, no token stored), so the security logic lives in one tested place.
"""
from __future__ import annotations

import os
import sys
import time
from typing import Any

import jwt
from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.auth.provider import AccessToken
from mcp.server.auth.settings import AuthSettings
from mcp.server.fastmcp import Context, FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from pydantic import AnyHttpUrl
from urllib.parse import urlsplit
from starlette.requests import Request
from starlette.responses import JSONResponse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "j2"))
from invoice_tool import (  # noqa: E402  (J2's tool, reused unchanged)
    Caller, InvalidInput, InvoiceTool, NotFound, UpstreamError, set_verified_caller,
)
import invoice_tool  # noqa: E402

REQUIRED_SCOPE = "invoices:read"
TENANT_CLAIM = "custom:tenant_id"  # set by a Cognito Pre Token Generation trigger (update2.md, P1)


class VerifiedToken(AccessToken):
    """What the verifier proved about the caller."""
    user_id: str
    tenant_id: str


class JwtVerifier:
    """
    Verifies the user's access token on every MCP request: RS256 signature, issuer, audience (this server
    only: the platform's own verifier sets verify_aud=False, core/middleware/auth/token_verifier.py:38),
    expiry, and the read scope. In production `key_for` is jwt.PyJWKClient(jwks_url).get_signing_key_from_jwt.
    """

    def __init__(self, key_for: Any, issuer: str, audience: str) -> None:
        self._key_for = key_for
        self._issuer = issuer
        self._audience = audience

    async def verify_token(self, token: str) -> VerifiedToken | None:
        try:
            claims = jwt.decode(
                token, self._key_for(token), algorithms=["RS256"], audience=self._audience, issuer=self._issuer,
                options={"require": ["exp", "iss", "aud", "sub"]},
            )
        except jwt.PyJWTError:
            return None
        scopes = str(claims.get("scope", "")).split()
        tenant = claims.get(TENANT_CLAIM)
        if REQUIRED_SCOPE not in scopes or not isinstance(tenant, str) or not tenant:
            return None
        return VerifiedToken(token=token, client_id=str(claims.get("client_id", "")), scopes=scopes,
                             expires_at=int(claims["exp"]), user_id=str(claims["sub"]), tenant_id=tenant)


def build_server(tool: InvoiceTool, verifier: JwtVerifier, issuer: str, public_url: str) -> FastMCP:
    mcp = FastMCP(
        "invoices",
        instructions="Read-only access to the caller's own invoices.",
        token_verifier=verifier,
        auth=AuthSettings(issuer_url=AnyHttpUrl(issuer), resource_server_url=AnyHttpUrl(public_url),
                          required_scopes=[REQUIRED_SCOPE]),
        stateless_http=True,   # no server-side session: any replica can answer any request
        json_response=True,
        # DNS-rebinding protection: only the public host is accepted, and no browser origins at all.
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=True,
                                                     allowed_hosts=[urlsplit(public_url).netloc], allowed_origins=[]),
    )

    @mcp.tool(annotations=ToolAnnotations(title="Get invoice", readOnlyHint=True, destructiveHint=False,
                                          idempotentHint=True, openWorldHint=False))
    def get_invoice(invoice_id: str, ctx: Context) -> dict[str, Any]:
        """Return one of the caller's invoices: status, amount in minor units, currency, due date.

        Args:
            invoice_id: The invoice ID, e.g. inv_AbCdEf123456.
        """
        token = get_access_token()
        if not isinstance(token, VerifiedToken) or token.expires_at is None or token.expires_at <= time.time():
            raise ToolError("not authorized")
        reset = set_verified_caller(Caller(user_id=token.user_id, tenant_id=token.tenant_id))
        try:
            return tool.get_invoice(task_id=f"mcp:{ctx.request_id}", invoice_id=invoice_id)
        except InvalidInput as err:
            raise ToolError(str(err)) from None          # safe: our own message about the input's shape
        except NotFound:
            raise ToolError("invoice not found") from None  # same for missing and other tenant's
        except (UpstreamError, PermissionError):
            raise ToolError("billing service unavailable") from None  # no internals reach the model
        finally:
            invoice_tool._caller.reset(reset)

    @mcp.custom_route("/health", methods=["GET"])
    async def health(_: Request) -> JSONResponse:  # unauthenticated, reveals nothing
        return JSONResponse({"status": "ok"})

    return mcp


if __name__ == "__main__":  # production wiring; the broker and transport are deployment choices
    raise SystemExit("wire a CredentialBroker and run build_server(...).run(transport='streamable-http')")
