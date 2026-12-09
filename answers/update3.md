# Update 3: Judge AI work (J1, J2)

Code read:
- **ABCA:** `main` at `681770d5`.
- **Agentic platform:** pinned `d94cc2f`.

Paths are relative to each repo root. Every claim was checked in the code at these commits.

Code for J1 (the three tests) and J2 (the secure rewrite) is in `solutions/j1/` and `solutions/j2/`; its README says how to run the tests.

---

## J1: "Add `depends_on`, scan all tasks every minute, start any whose dependencies are COMPLETED"

**Verdict:** the data model is right, but the trigger, the start step and the meaning of "done" are wrong. ABCA already ships a version that fixes all three.

### What's right
- **A `depends_on` list on each task.** ABCA keeps the same field on each orchestration row (`cdk/src/handlers/shared/orchestration-reconcile.ts:131`).
- **Start only when all dependencies are done.** ABCA uses the same rule: `depends_on.every(dep => ... === 'succeeded')` (`:131`).
- **A periodic sweep as a safety net.** ABCA has one, every 10 minutes and as a backup only (`cdk/src/constructs/stranded-orchestration-reconciler.ts:107-109`).

### What's risky
1. **Scale.**
   - A full scan every minute costs work in proportion to the whole task table, even when nothing changed. It also adds up to 60 seconds of delay before a dependent starts.
   - ABCA reacts to the TaskTable stream, filtered to terminal statuses (`cdk/src/constructs/orchestration-reconciler.ts:152-161`). Work happens only when a task finishes, and only for that task's orchestration.
   - ABCA's backup sweep is still a full `ScanCommand` (`cdk/src/handlers/reconcile-stranded-orchestrations.ts:124-142`). It's tolerable at 10 minutes, but it's the next thing to fix at scale.
2. **Two scans can start the same task.**
   - An overrunning scan, a Lambda retry, or the scan racing another path can each read "A done, B not started", and then both create B. The result is two agents and two PRs.
   - ABCA hit exactly this bug: the stream reconciler and the sweep both created the task, because the idempotency check in `createTaskCore` is an eventually consistent GSI read (`cdk/src/handlers/shared/orchestration-release.ts:434-447`).
   - **ABCA's fix is claim, then create:**
     - A conditional update moves the row `blocked|ready → releasing` before the task is created. The loser gets `ConditionalCheckFailed` and creates nothing (`:451-469`).
     - If the create fails, the claim is rolled back (`:600`).
     - The claim is finalized as `releasing → released` only if the row is still `releasing` (`:618-631`).
3. **COMPLETED doesn't mean the work is good.**
   - The agent picks its own outcome (`agent/src/pipeline.py:1760-1785`), and finalize accepts it without checking GitHub (`cdk/src/handlers/shared/orchestrator.ts:1163`).
   - A task can be `COMPLETED` with a failed build. ABCA requires `COMPLETED && build_passed !== false` (`orchestration-reconcile.ts:84-86`).
   - **ABCA's own check has a hole:** `!== false` lets `undefined` pass, and the agent writes `None` when the build was inert (`agent/src/pipeline.py:1714`). So "no build ran" counts as a pass.
4. **Failure, cancel and cycles aren't handled.**
   - If A fails or is cancelled, B waits forever and is rescanned every minute. ABCA marks A `failed` and every dependent, direct or indirect, `skipped` (`orchestration-reconcile.ts:140-161`).
   - In an A↔B cycle neither task ever starts, and nothing reports it. ABCA rejects the graph when it's created (`cdk/src/handlers/shared/orchestration-dag.ts:82`, called at `orchestration-store.ts:758`).
5. **"Start" doesn't say which branch to start from.**
   - ABCA stacks B on its one predecessor's branch. For a diamond (several predecessors) it branches from `main` and merges each predecessor's branch in (`cdk/src/handlers/shared/orchestration-base-branch.ts:73-93`).
   - It reads the predecessor's branch name, which is saved when the claim is finalized (`orchestration-release.ts:618-631`).

### Three tests to demand
1. **Two schedulers at once start B exactly once.**
   - Setup: A is `COMPLETED` and B depends on it. Two releasers run concurrently from the same stale read.
   - Expect: one B task row, one `createTask` call, and the loser exits without creating anything.
   - Run it against DynamoDB in the emulator tier (`cdk/test/emulator/`, `mise.toml:269-280`), not with mocks. ABCA's own test builds the `ConditionalCheckFailedException` by hand (`cdk/test/handlers/shared/orchestration-release.test.ts:683-684`). That shows the losing path handles the error, not that DynamoDB actually rejects the second claim. The tier has no orchestration test today.
2. **A COMPLETED task with a failed or unknown build doesn't release B.**
   - With `build_passed=false`: B becomes `skipped`.
   - With `build_passed` absent: B isn't started. This passes only under a strict `=== true` check.
   - With `COMPLETED` but no PR at the recorded commit: B isn't started.
3. **Failures and cycles end instead of waiting forever.**
   - In A→B→C, A ends `FAILED` (and in a second case `CANCELLED`): B and C become `skipped` and the orchestration completes.
   - An A↔B graph is rejected with `cycle` and no rows are written.

### Keep vs change
**Keep:**
- `depends_on` on each task.
- Start only when all dependencies are done.
- A periodic sweep, as a backup only.

**Change:**

| Proposed | Change to |
|---|---|
| A scan every minute as the trigger | The TaskTable stream on terminal status, with a slow sweep as a backup |
| Check, then create | A conditional claim (`blocked→releasing`) before the create, rolled back if the create fails |
| Done = `COMPLETED` | `COMPLETED`, `build_passed === true`, and the PR exists at the recorded commit |
| Nothing on failure | Skip every dependent, direct or indirect |
| No cycle check | Validate the graph when it's created |

---

## J2: Tool that builds the API URL from model input, uses a shared admin key from `.env`, stores the user's token in the task record, and logs headers on failure

### Problems
| # | Problem | Severity | Why |
|---|---|---|---|
| 1 | The URL is built from a model-supplied value | **Critical** | Prompt injection controls the request. `169.254.169.254`, `@evil.com` or `../admin` reaches internal services (SSRF), and the admin key goes to whatever host is named. If the model picks the ID, it can fetch another customer's record (IDOR). |
| 2 | A shared admin key | **Critical** | Every user acts as admin (a confused deputy). There's no least privilege and no per-user limit. Combined with #1, anyone who can inject a prompt is admin. |
| 3 | The key is in a `.env` file in the repo | **Critical** | It stays in git history forever, and everyone with repo access, including an agent that clones the repo, can read it. It must be rotated; deleting the file isn't enough. |
| 4 | The user's token is stored in the task record | **High** | A bearer credential sits at rest. Task readers, stream consumers (`cdk/src/constructs/task-table.ts:131-142`), DLQs and backups all get it. It outlives logout and revocation. |
| 5 | Request headers are logged on failure | **High** | `Authorization` and the key land in logs that more people can read, for longer. An attacker can force the failure using #1. |
| 6 | The response isn't scoped | **High** | Everything the admin can see goes into the model's context, and from there into history or memory. That's a cross-tenant leak. |
| 7 | No redirect, timeout or egress control | **Medium** | Following a redirect forwards `Authorization` to another host. |
| 8 | No per-user audit identity | **Medium** | Every call looks like "admin". |

### How the repos handle it today
**ABCA, done right**
- **The secret's ARN is passed, not its value; the value is fetched at runtime.** The blueprint carries the ARN (`cdk/src/handlers/shared/orchestrator.ts:427`). The Lambda resolves it with `GetSecretValue` (`cdk/src/handlers/shared/context-hydration.ts:371-385`), and so does the agent (`agent/src/config.py:45-66`).
- **Per-user Linear OAuth tokens are in the AgentCore Identity vault, not in task rows.** The grant is limited by provider-name prefix (`cdk/src/constructs/linear-identity-vault.ts:51`).
- **Bedrock credentials are per task.** STS `AssumeRole` with session tags (`agent/src/bedrock_creds_helper.py:182-186`). The tags are kept out of `os.environ` on purpose (`agent/src/runner.py:157-158`).
- **Logs are redacted.** Secret env vars, `authorization: bearer ...` and `?token=` are scrubbed (`agent/src/shell.py:131-161`). A failed OAuth exchange logs only the error code (`cdk/src/handlers/slack-oauth-callback.ts:88-90`).

**ABCA, done wrong**
- **The GitHub push token is exported to the environment that untrusted code inherits:** `os.environ["GITHUB_TOKEN"]` and `GH_TOKEN` (`agent/src/runner.py:186-187`, `agent/src/config.py:65`). Claude Code's Bash tool, and any repo script, can read it. DNS filtering is only in observation mode and 443 is open to anywhere (`cdk/src/stacks/agent.ts:572`), so it can be sent out.
- **The token belongs to the repo or the platform, not the user** (`orchestrator.ts:427`). Repos have no owning team (`cdk/src/handlers/shared/repo-config.ts:157-211`), so any user gets it.
- **Redaction is a denylist** of 5 names plus a few patterns (`agent/src/shell.py:131-137`). A new secret leaks by default.

**Agentic platform, done right**
- **`caller_identity.py` derives `user_id` from the verified context, never from the body, and fails closed with a 403** (`src/agentic_platform/service/memory_gateway/api/caller_identity.py:7-21`). All four memory controllers overwrite the body's `user_id` with it (`create_memory_controller.py:12`, `get_memory_controller.py:12`, `get_session_controller.py:12`, `upsert_session_controller.py:14`).
- **The user's token is forwarded per request through a contextvar and never stored** (`src/agentic_platform/core/context/request_context.py:8-25`). It goes to the memory and retrieval gateways (`core/client/memory_gateway/memory_gateway_client.py:24-29`, `core/client/retrieval_gateway/retrieval_gateway_client.py:17-19`), and each one verifies it again.
- **JWT signatures are checked against the pool's JWKS, with RS256 pinned** (`core/middleware/auth/token_verifier.py:25-39`).

**Agentic platform, done wrong**
- **The LLM gateway uses exactly the "shared admin key" pattern.** The LiteLLM client ignores the user's token and sends the static `LITELLM_KEY` (`core/client/llm_gateway/litellm_gateway_client.py:18`, `:31-41`). That key is the LiteLLM master key (`infrastructure/modules/litellm/agent-secret.tf:17-20`, the same value as `litellm-secret.tf:30`).
- **`verify_aud: False`** (`token_verifier.py:38`). Every gateway accepts the same raw token, so one leaked token works everywhere.
- **Service identity comes from a header the caller controls:** `X-Service-ID` overrides the token's `client_id` (`core/middleware/auth/token_auth_converter.py:32-34`), and CORS allows that header (`core/middleware/configure_middleware.py:40`). Same class of bug as the URL tool.
- **`ENVIRONMENT=local` turns auth off and makes every caller `test-user-123`** (`core/middleware/auth/auth_middleware.py:104-121`). The AgentCore deploy README tells deployers to set it and to paste the LiteLLM key as an env var (`infrastructure/stacks/agentcore-runtime/README.md:42-45`). The runtime's JWT authorizer defaults to `null` (`infrastructure/stacks/agentcore-runtime/variables.tf:48`).

### How access and data scope should work
1. **Identity comes from the verified credential only.**
   - Apply the `caller_identity.py` pattern everywhere.
   - Tool arguments never carry the user or the tenant.
2. **The server builds the URL; the model supplies only a validated ID.**
   - Fixed base URL and path template.
   - The ID is checked against a regex and URL-encoded.
   - No redirects, a timeout, and an egress allowlist.
   - The resource must belong to the caller's tenant; otherwise return 404.
3. **Each call uses a scoped, short-lived credential.**
   - Exchange the user's token for one limited to this API (RFC 8693), or mint one from a vault, as ABCA does for Linear.
   - Service secrets go in Secrets Manager, with only the ARN in config and an IAM grant on that single ARN.
   - Delete `.env`, rotate the key, scan the git history, and add a pre-commit secret scan.
4. **Never persist user tokens.**
   - The task stores a reference (`user_id`, `tenant_id`, vault provider), and the token is minted when needed.
   - A long-running task keeps its refresh grant in the vault.
5. **Logs use an allowlist:** status, host plus path template, request ID, user and tenant. Never headers or bodies. Redaction is a backstop only.
6. **Each hop checks the token is meant for it.**
   - `verify_aud` on, with one audience per gateway.
   - Service identity from `client_id` only.
   - Agent secrets come from a credential helper, not the environment untrusted code inherits.
7. **Return only what the caller may see:** filter by tenant and minimal fields, and mark the result as untrusted before it reaches the model.

**Tests to demand:**
- **SSRF:** model input of `169.254.169.254`, `../admin` or `x@evil.com` is rejected, and no request goes out.
- **Cross-tenant ID:** another tenant's ID returns 404.
- **Logs:** a forced failure leaves no `Authorization` header and no key in the captured logs.
- **Task record:** the record has no token field.

---

## Reflection

The design docs were wrong three times. `ORCHESTRATOR.md` describes a 10 tasks/hour rate limit and a system-wide concurrency check that don't exist in code. `SURFACE_AGNOSTIC_ORCHESTRATION.md` says Jira seeding is "not reachable", but `jira-webhook-processor.ts` calls it.
In U1 I started from the docs and only caught the gaps because I searched the code afterwards.
I'd now treat every doc statement as a claim to verify in code, the same standard I'd apply to an agent's "all tests pass". That would also change how I wrote U1: lead with what the code does, and note doc differences beside it.

## What I verified myself
- **J1:** I confirmed in `orchestration-reconcile.ts` that a task can be `COMPLETED` with `build_passed === false`, so COMPLETED alone is the wrong release signal. I checked that dependents are released from a DynamoDB stream (`DynamoEventSource` in `constructs/orchestration-reconciler.ts`), not by polling, and that the scheduled sweep exists only as a backstop.
- **Where I relied on the AI (J2):** these checks are the AI's runs, not mine. It confirmed the real examples cited: the GitHub token is exported to the agent's environment (`runner.py:186-187`), `verify_aud` is `False` (`token_verifier.py:38`), and `X-Service-ID` overrides the token's `client_id` (`token_auth_converter.py:32-34`). It ran the rewrite's tests: 24 pass, covering SSRF, cross-tenant 404, no auth in logs, and no token in the record.
