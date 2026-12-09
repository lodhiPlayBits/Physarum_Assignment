# Code for the take-home answers

Code for the items I answered: **E1, J1, J2, P1, E5**, plus **E6** as an extra. Each folder maps to a section of `../answers/update2.md` (E1, E5, E6, P1) or `../answers/update3.md` (J1, J2).

This is standalone reference code, not a patch: neither repo was modified. Each file names the ABCA or agentic-platform file and line it would plug into (ABCA `681770d5`, agentic-platform `d94cc2f`).

## Run it

Everything runs with only Docker installed:

```bash
bash scripts/run-all.sh
```

Last run (9 Dec 2026):

| Suite | Result |
|---|---|
| TypeScript type check (`strict`) | clean |
| Jest: E1, J1, P1 budgets, E5 | **39 passed** (23 unit + 16 against DynamoDB Local) |
| pytest: J2 | **24 passed** |
| pytest: E5 Python hash | **9 passed** |
| pytest: E6 MCP server (real JSON-RPC over streamable HTTP, real RS256 JWTs) | **16 passed** |
| Postgres: P1 row-level security | **5 of 5 checks passed** |

Without Docker databases, the unit tests run alone: `npm ci && npx jest` (23 pass, 16 are reported as skipped) and `cd j2 && pytest`.

### Why some tests need DynamoDB Local
Exactly-once release, no budget overshoot and single-use approval are properties of DynamoDB's conditional writes. A mock that throws `ConditionalCheckFailedException` on cue can't prove them; ABCA's own release test does exactly that (`cdk/test/handlers/shared/orchestration-release.test.ts:683-684`). So these suites run against `amazon/dynamodb-local`, and are skipped, not faked, without it.

I also checked that the tests really detect the bugs. With each guard removed, the tests that cover it fail; with the guard restored, they pass:

| Guard removed | Result |
|---|---|
| E1 claim condition (`#status = :from AND attribute_not_exists(pending_deps)`) | both race tests fail (more than one start) |
| P1 `available >= :r` | the overshoot test fails: 20 of 20 reservations succeed instead of 4 |
| P1 `ENABLE`/`FORCE ROW LEVEL SECURITY` on `memory` | the RLS test fails: tenant A sees tenant B's rows |
| E6 JWT audience check (what the platform turns off at `token_verifier.py:38`) | the "token for another service" test fails: it gets in |

## Files

### E1: task B depends on task A (`../answers/update2.md` § E1)
| File | What |
|---|---|
| `e1/task-status.ts` | ABCA's status machine plus `BLOCKED`: pre-active (no slot), `BLOCKED → SUBMITTED / FAILED / CANCELLED`, no `BLOCKED → RUNNING`. New lines are marked `E1` |
| `e1/task-dependencies.ts` | `validateDependencies` (400/403/404/409/422, depth ≤ 10); `isSatisfied` and `planDependencyOutcome` (pure); `buildCreateTransaction` (B + edges + `ConditionCheck` on A, which closes the submit race); `applyDependencyOutcome` (idempotent `DELETE pending_deps`, then the conditional `BLOCKED → SUBMITTED` claim; only the winner starts the orchestrator) |
| `e1/graph.ts` | Cycle check (Kahn's algorithm) for a batch submit. A single submit can't form a cycle, because dependencies must already exist and can't be edited |

"A is done" is stricter than ABCA today: `COMPLETED` **and** `build_passed === true` **and** the PR's head on GitHub equals the commit A recorded.

### J1: the three tests to demand (`../answers/update3.md` § J1)
| File | Test |
|---|---|
| `j1/release-race.emulator.test.ts` | **1.** 10 concurrent deliveries of A's `COMPLETED` start B exactly once; a diamond (A and C) releases B once, only after both |
| `j1/done-definition.test.ts` | **2.** `COMPLETED` with `build_passed` false or absent, or without a verified PR, does not release B. Each case also shows what the proposal and ABCA's current check would do |
| `j1/failure-chain.test.ts`, `j1/failure-chain.emulator.test.ts` | **3.** A→B→C with A failed: B and C fail; cancel propagates as cancel; a late success changes nothing; A↔B is rejected as a cycle; the submit-time race leaves no stuck B |

### J2: secure rewrite of the tool (`../answers/update3.md` § J2)
| File | What |
|---|---|
| `j2/invoice_tool.py` | Fixed https origin; the model supplies only an ID matching `^inv_[A-Za-z0-9]{12}$`; the tenant comes from the verified identity (the `caller_identity.py` pattern) and fails closed; a short-lived credential per call for this audience and scope (≤ 300 s), with no static key; no redirects; the response's tenant is checked and only allowlisted fields are returned; logs use an allowlist plus a redacting filter; the task record stores a credential *reference* only |
| `j2/test_invoice_tool.py` | The 4 asked-for tests (SSRF, cross-tenant 404, no auth in logs, no token in the record), plus fail-closed identity, redirects, long-lived credentials and field allowlisting |

The fakes sit only at the network and credential edges; the validation, scoping, logging and storage logic under test is the real code. Writing the logging test caught a real bug in my first version of the redaction filter, which produced a blank message.

### P1: tenant budgets and memory isolation (`../answers/update2.md` § P1)
| File | What |
|---|---|
| `p1/budget-ledger.ts` | `reserve` (tenant and user in one transaction; `available >= hold`; a task can hold only once) and `settle` (charge actual spend, release the rest; idempotent through `contains(holds, task)`). Integer cents, no floats |
| `p1/memory-rls.sql` | `tenant_id NOT NULL` on `session_context` and `memory`, `ENABLE` + `FORCE` RLS, `USING` + `WITH CHECK` on `current_setting('app.tenant_id', true)`, and a gateway role with `NOBYPASSRLS`. The tenant is set per transaction with `SET LOCAL`, from the verified token |
| `p1/memory-rls.test.sql` | Run in real Postgres: no-`WHERE` queries see one tenant only; no tenant set means no rows; cross-tenant insert, update and delete are refused; the setting doesn't outlive the transaction |

### E5: single-use, hash-bound approval (`../answers/update2.md` § E5)
| File | What |
|---|---|
| `e5/approval.ts` | Canonical JSON (JCS rules, integers only) and SHA-256 `actionHash`; `decide` (the approver must echo the hash they were shown, can't approve their own request, can't decide late); `consume` (`APPROVED → CONSUMED` only if the recomputed hash matches and it hasn't expired) |
| `e5/canonical_action.py` | The same hash in Python, for ABCA's PreToolUse hook |
| `e5/contracts/approval-hash-vectors.json` | Shared vectors: both languages must produce the same hash (key order ignored, amount and commit significant, Unicode and escapes) |
| `e5/*.test.ts`, `e5/test_canonical_action.py` | €50 approved, then €500 refused; 10 concurrent consumes give exactly 1 winner; self-approval, wrong hash, expiry and denial are all refused; TypeScript and Python agree |

### E6 (extra): read-only MCP tool `get_invoice` (`../answers/update2.md` § E6)
| File | What |
|---|---|
| `e6/invoice_mcp_server.py` | A FastMCP server in the platform's MCP server style, on streamable HTTP and stateless (any replica can answer). The MCP SDK's own bearer auth uses `JwtVerifier`: RS256 signature, issuer, **audience**, expiry, `invoices:read` scope and a tenant claim. One tool, annotated `readOnlyHint`; its only input is `invoice_id`. The body is J2's `InvoiceTool`, unchanged. The model gets generic error messages only. `/health` is open. Only the public host is accepted (DNS-rebinding protection) |
| `e6/test_invoice_mcp_server.py` | 401 for no token, a bad signature, another service's audience, the wrong issuer, an expired token, a missing scope, or a missing tenant, and the billing API is never called. A request for another host is refused. `tools/list` shows one read-only tool with no tenant argument. A tenant argument from the model is ignored. Another tenant's invoice is "not found". An SSRF ID is refused. A billing failure reaches the model as "billing service unavailable", with no internals |

## What's real and what's sketched
- **Real and tested:** all the logic above, the DynamoDB condition expressions (run against DynamoDB Local), and the RLS policies (run in Postgres 16).
- **Sketched:**
  - The wiring into ABCA: the stream consumer call, the CDK table and the 10-minute `BLOCKED` sweep. Each file names its plug-in point. ABCA's `AGENTS.md` asks contributors to ask before adding constructs.
  - The GitHub check that fills `verified_pr_head_sha`.
  - The J2 credential broker and HTTP transport, which are interfaces with production-shaped defaults.
  - The KMS-signed token checked at the refund API (E5).
- **Differences from ABCA:**
  - The DynamoDB client is passed in, not module-level, so tests can point it at the emulator.
  - Jest 29 and TypeScript 5 are used here, where ABCA uses Jest 30 and TypeScript 6.
  - The RLS test tables leave out the pgvector `embedding` column.
