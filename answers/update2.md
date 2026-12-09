# Update 2: Extend (E1, E5, P1, plus E6)

Code read:
- **ABCA:** `main` at `681770d5`.
- **Agentic platform:** pinned `d94cc2f`.
- **Strands 1.23.0:** the version in `uv.lock`. Paths starting `strands/` are in that package.

Paths are relative to each repo root. Every "today" claim was checked in the code at these commits.

Code for E1, E5, P1 and E6 is in `solutions/` (`e1/`, `e5/`, `p1/`, `e6/`); its README says how to run the tests and what each file maps to.

---

## E1: Task B depends on task A and starts from A's branch

### What already exists
ABCA already releases Linear and Jira sub-issues in dependency order. E1 generalises that mechanism to any task submitted through the API or CLI.

| Piece | Where |
|---|---|
| Dependency graph: one row per child with `depends_on`, `child_status`, `child_branch_name` | `cdk/src/handlers/shared/orchestration-store.ts:54-142` |
| Cycle check at seed time | `cdk/src/handlers/shared/orchestration-dag.ts:82`, `:161-171` |
| Trigger: TaskTable stream, filtered to terminal statuses | `cdk/src/constructs/orchestration-reconciler.ts:152-161` |
| "Succeeded" = `COMPLETED && build_passed !== false`; a failure skips every dependent | `cdk/src/handlers/shared/orchestration-reconcile.ts:84-86`, `:104-183` |
| Exactly-once release: conditional claim `blocked\|ready → releasing` | `cdk/src/handlers/shared/orchestration-release.ts:445-460`, `:606-625` |
| Base branch: one predecessor gives its branch; two or more give `main` plus merges | `cdk/src/handlers/shared/orchestration-base-branch.ts:73-93`; `cdk/src/handlers/shared/orchestrator.ts:849-853`; `agent/src/repo.py:813-861` |

**Gap:** a plain task can't name another task as a dependency. Also, "done" is the agent's own claim, because finalize never checks GitHub (`orchestrator.ts:1163-1226`).

### Design
- **New status `BLOCKED`.** No compute and no concurrency slot.
- **Dependencies are immutable.** They're set only at create time and may only point at tasks that already exist.
- **Release by conditional write.** A's terminal event removes A from B's pending set. The caller that empties the set then claims `BLOCKED → SUBMITTED`. Only that caller starts the orchestrator.
- **"A is done"** = `COMPLETED`, no failed build, **and** A's PR exists on GitHub at the head commit A recorded.
- **B starts from A's branch at that commit.** It catches up later by **merging** A's changes, not rebasing: a rebase needs a force push, which is soft-denied at `agent/policies/soft_deny.cedar:38-57`.

### Where it plugs in

| Change | File |
|---|---|
| `BLOCKED` added to `TaskStatus` and `PRE_ACTIVE_STATUSES` (not `ACTIVE`). `VALID_TRANSITIONS[BLOCKED] = [SUBMITTED, FAILED, CANCELLED]`. `PENDING_UPLOADS` may also go to `BLOCKED` | `cdk/src/constructs/task-status.ts:48`, `:94`, `:126` |
| Validate dependencies after idempotency (`:400-456`) and before the budget check (`:462`). Start status at `:769`. Replace the single `Put` at `:828` with a transaction. The orchestrator invoke at `:878` already skips non-`SUBMITTED` tasks | `cdk/src/handlers/shared/create-task-core.ts` |
| New module: `validateDependencies`, a pure `planDependencyOutcome`, and `applyDependencyOutcome` | `cdk/src/handlers/shared/task-dependencies.ts` (new) |
| Called for each terminal record. TaskTable has 2 stream consumer slots and one is used, so reuse that consumer rather than adding another | `cdk/src/handlers/orchestration-reconciler.ts:1813`; `cdk/src/constructs/task-table.ts:131-142` |
| Reverse-edge table | `cdk/src/constructs/task-dependency-table.ts` (new); `cdk/src/stacks/agent.ts` near `:345` |
| Sweep of `BLOCKED` tasks every 10 min: query `StatusIndex`, then release, fail or time out | `cdk/src/handlers/reconcile-blocked-tasks.ts` (new); index at `cdk/src/constructs/task-table.ts:156-158` |
| Base branch passed through the existing `channel_metadata.orchestration_base_branch`, so the agent contract doesn't change | `orchestrator.ts:849-853` |
| Error codes | `cdk/src/handlers/shared/response.ts:32` |
| Types, mirrored for `check:types-sync` | `cdk/src/handlers/shared/types.ts:159`, `:872`; `cli/src/types.ts`; `web/src/core/api/types.ts` |
| `--depends-on` flag | `cli/src/commands/submit.ts` |

ABCA's `AGENTS.md` says to ask before adding new constructs. The new table and the sweep both count.

### Data and API
```ts
// TaskRecord additions
depends_on?: string[];          // immutable, ≤5 task_ids
pending_deps?: Set<string>;     // DynamoDB String Set; removed when empty
dependency_depth?: number;      // 1 + max(dep depth), ≤10
dependency_base?: { task_id: string; branch: string; sha: string };
blocked_reason?: 'DEPENDENCY_FAILED'|'DEPENDENCY_CANCELLED'|'DEPENDENCY_ABANDONED'|'DEPENDENCY_TIMEOUT';

// TaskDependencyTable: PK "task#<A>", SK "dependent#<B>", ttl 90d
```
`POST /tasks {..., depends_on: ["<A>"]}` returns one of:

| Response | When |
|---|---|
| `201 BLOCKED` | A is still running |
| `201 SUBMITTED` | A already succeeded |
| `400` | Duplicate IDs, more than 5 dependencies, or depth over 10 |
| `404` | A is unknown or has expired |
| `403` | A belongs to another owner or team |
| `422` | A targets another repository |
| `409 DEPENDENCY_FAILED` | A already failed |

### Key writes
1. **Create (fixes the race at submit):** one `TransactWriteItems`:
   - `Put` B as `BLOCKED`, with `attribute_not_exists(task_id)`
   - `Put` the edge `task#A / dependent#B`
   - `ConditionCheck` that A's status is `NOT IN (COMPLETED, FAILED, CANCELLED, TIMED_OUT)`

   If the check fails, A finished meanwhile: re-read A, then create B as `SUBMITTED` or return 409.
2. **Release:** `DELETE pending_deps :a` with the condition `#status = BLOCKED` and `ALL_NEW`. Removing the same element twice does nothing. If the set is now empty, call `transitionTask(B, BLOCKED, SUBMITTED)`. It checks `VALID_TRANSITIONS` and the condition `#status = :fromStatus` (`orchestrator.ts:221-276`), extended with `attribute_not_exists(pending_deps)`. The loser of the race gets `ConditionalCheckFailed`, which is a no-op.
3. **Cycles:** dependencies can only point at existing tasks and can't be edited, so a cycle can't form. No graph search is needed.

### If A fails, is cancelled, or is abandoned
| A ends as | B |
|---|---|
| `FAILED`, `TIMED_OUT`, or `COMPLETED` with a failed build | `BLOCKED → FAILED (DEPENDENCY_FAILED)`. B's own terminal record cascades to its dependents through the same stream |
| `CANCELLED` | `BLOCKED → CANCELLED (DEPENDENCY_CANCELLED)` |
| Stuck without finishing | The existing stranded reconciler fails A (`cdk/src/handlers/reconcile-stranded-tasks.ts:43-60`, `cdk/src/handlers/reconcile-admission-queue.ts:81`), and that cascades |
| A's event lost, or B blocked for more than 7 days | The sweep releases B, or fails it with `DEPENDENCY_TIMEOUT` |

There's no automatic re-pointing to a re-run of A: allowing B's dependencies to change would bring cycles back.

### Tests
1. **Duplicate delivery of A's `COMPLETED`, run concurrently:** B becomes `SUBMITTED` and the orchestrator is invoked exactly once.
2. **B depends on A and C, and both finish together:** B is released once, and only after both.
3. **Chain A → B → C with A `FAILED`:** B and C end `FAILED/DEPENDENCY_FAILED`. With A `CANCELLED` instead, B ends `CANCELLED`. A late success event for A after that changes nothing.
4. **A finishes between B's validation and B's transaction:** B is created `SUBMITTED`, not stuck. If A failed, 409 and no row for B.
5. **Submit validation and the status machine:** 404, 403, 422 and 400 as in the table above. `transitionTask(B, BLOCKED, RUNNING)` throws. `BLOCKED` is not in `ACTIVE_STATUSES`.

Tests 1 and 2 must run against a real conditional-write engine: ABCA's emulator tier (`cdk/test/emulator/`, `mise run test:integration`). A mocked suite would pass them without proving anything.

### What can go wrong
- **A crash between the claim and the orchestrator invoke.** B sits in `SUBMITTED` and the stranded reconciler fails it after 20 min. I chose a visible failure over a possible double start.
- **Budget is re-checked only at submit (Update 1).** B may be released days later, so re-check the budget before the `BLOCKED → SUBMITTED` claim.
- **A changes after B starts.** B records `dependency_base.sha` and is marked stale when A's head moves. **ABCA can't see that today:** the GitHub webhook drops `push` and `pull_request` events (`cdk/src/handlers/github-webhook.ts:94`). Restacks today fire only after ABCA's own iteration tasks (`cdk/src/handlers/orchestration-reconciler.ts:1181-1192`).
- **A is squash-merged.** B's branch still contains A's original commits. The platform must run `rebase --onto main <A's head commit>` with `--force-with-lease`.
- **Cancelling a `BLOCKED` task must not release a concurrency slot.** The same bug exists today for `SUBMITTED` (`cdk/src/handlers/reconcile-stranded-tasks.ts:292-317`).

---

## E5: Human approval before a risky action (refund call, editing a CI workflow)

### What already exists in ABCA (soft deny)
| Step | Where |
|---|---|
| Soft rules: `forbid` plus a catch-all `permit`, each with `@approval_timeout_s` and `@severity` | `agent/policies/soft_deny.cedar:6-7`, `:38-103` |
| Tool-to-Cedar mapping: every tool is evaluated as `invoke_tool`; `Write`/`Edit` also as `write_file` with `file_path`; `Bash` as `execute_bash` with `command`. Cedar sees no other tool arguments | `agent/src/policy.py:1313-1335`, `:1116-1119` |
| Pause: the PreToolUse hook blocks and polls | `agent/src/hooks.py:551`, `:708-1103`, poll loop `:1177-1268` |
| Pending row and status change in one transaction: `PENDING` row plus `RUNNING → AWAITING_APPROVAL` | `agent/src/task_state.py:648-727`; table `cdk/src/constructs/task-approvals-table.ts:97-108` |
| Approve: conditional on `status = PENDING AND user_id = :caller AND deadline_epoch > now`, plus a guard on the task's state | `cdk/src/handlers/approve-task.ts:169-212` |
| Resume: `AWAITING_APPROVAL → RUNNING`, guarded on `awaiting_approval_request_id` | `agent/src/task_state.py:729-789` |
| Timeout: treated as a deny and the task continues. A container that dies is failed after 2h | `hooks.py:924-958`, `:1006-1031`; `cdk/src/handlers/reconcile-stranded-tasks.ts:68-78` |

**Gaps:**
- No rule covers `.github/workflows`, and Bash writes bypass `write_file` rules anyway.
- The user approves their own task (`approve-task.ts:177`).
- The approver sees a 256-character preview (`hooks.py:70`).
- `tool_input_sha256` is stored (`hooks.py:811`) but never checked.
- Wide scopes like `all_session` turn one approval into a blanket pass (`hooks.py:987-989`).
- The chat agent can't pause at all: one shared agent, no session store (`agentic-platform/src/agentic_platform/agent/agentic_chat/controller/agentic_chat_controller.py:13`).

### Design: one approval contract, two ways to pause
| | Coding task (**hold**) | Chat conversation (**park**) |
|---|---|---|
| Pause | Today's blocking hook | A Strands `BeforeToolCallEvent` hook calls `event.interrupt()`. The agent stops with reason `"interrupt"` (`strands/hooks/events.py:111`; `strands/event_loop/event_loop.py:504`) |
| State | Sandbox memory plus the approval row | Session and pending interrupt in S3 through the session manager (`strands/types/session.py:136`, `:176-177`) |
| Resume on another server | No (Claude Code can't be checkpointed and moved) | Yes. Any pod loads the session and calls `agent([{"interruptResponse": …}])` (`strands/interrupt.py:82-95`) |

### Binding the approval to the exact action
- **The hash:** `action_hash = sha256(JCS(canonical action))`. The canonical action contains tenant, subject, tool, target, policy version and the arguments **as the tool will receive them**.
  - A refund hashes `{order_id, amount_minor:"5000", currency}`.
  - A push hashes `{repo, base_sha, head_sha, paths, diff_sha256}`. The commit ID is already a content hash.
- **At decision time,** the approver's request must echo the hash: condition `#status = :pending AND action_hash = :h`.
- **At execution time, single use:** recompute the hash, then write `APPROVED → CONSUMED` with the condition `#status = :approved AND action_hash = :h AND expires_at > :now`. Run the tool only if that write succeeds.
- **At the refund API itself:** a KMS-signed token `{approval_id, action_hash, aud, exp, jti}`. The API recomputes the hash from the request it received, and `approval_id` is the refund's idempotency key.
- **High-severity rules allow only the `this_call` scope.**

### Where it plugs in

**ABCA** (paths under `abca/`)

| Change | File |
|---|---|
| Rule `write_ci_workflows` (`file_path like "*.github/workflows/*"`, high severity, 1800s) | `agent/policies/soft_deny.cedar` |
| Pre-push gate bound to `head_sha`; catches Bash writes | `agent/src/post_hooks.py`, called before `ensure_pr` (`agent/src/pipeline.py:1711`) |
| `action_hash` replaces `tool_input_sha256`; full action stored in S3; consume before allow | `agent/src/hooks.py:806-826`, `:985-1004` |
| `transact_consume_approval` | `agent/src/task_state.py`, next to `:729` |
| Decision must echo the hash; approver role and self-approval check | `cdk/src/handlers/approve-task.ts:169-212`; `cdk/src/handlers/deny-task.ts:166-186` |
| Pending list shows the full action | `cdk/src/handlers/get-pending.ts`; `cli/src/commands/pending.ts`, `approve.ts` |
| Shared schema and hash test vectors, run by both the TS and Python suites (same precedent as `contracts/ua-vectors.json`) | `contracts/approval-action.schema.json`, `contracts/approval-hash-vectors.json` (new) |

**Agentic platform** (paths under `src/agentic_platform/`)

| Change | File |
|---|---|
| Approval gateway service; caller taken from the JWT, as in `caller_identity.py:9-21` | `service/approval_gateway/` (new) |
| Its client, which forwards the user's JWT | `core/client/approval_gateway/` (new) |
| `ApprovalHook`, registered **last** because hooks can modify `tool_use` (`strands/hooks/events.py:135`) | `agent/agentic_chat/agent/approval_hook.py` (new) |
| One agent per session with `S3SessionManager`; replaces the shared agent | `agent/agentic_chat/agent/agentic_chat_agent.py:43-46`; `controller/agentic_chat_controller.py:13` |
| New stream event and resume field | `core/models/streaming_models.py:14` (`APPROVAL_REQUIRED`); `core/models/api_models.py:22` (`resume: {approval_id}`) |

### Data
```ts
ApprovalRequest {
  approval_id; subject: {system, kind: 'task'|'conversation', id, tenant_id, requested_by}
  action: {tool_name, target, canonical_ref /* s3 */, summary}
  action_hash
  policy: {rule_ids, severity, policy_version, approver_role, allow_self_approval, scope: 'this_call'}
  resume: {mode: 'hold'|'park', interrupt_id?, tool_use_id?, request_id?}
  status: PENDING|APPROVED|DENIED|EXPIRED|CANCELLED|CONSUMED
  created_at; expires_at; ttl; decided_by?; decided_at?; consumed_at?
}
// PENDING→APPROVED|DENIED|EXPIRED|CANCELLED; APPROVED→CONSUMED|EXPIRED; all conditional
```
`SessionLease {session_id, owner_pod, lease_until}` is taken with a conditional write, so only one pod resumes a session at a time.

### If nobody approves
- **The request expires and the action is treated as denied.** Nothing is ever approved automatically.
- **Coding:** the tool is denied and the task continues.
- **Chat:** the session **must be resumed automatically with a deny.** Otherwise Strands rejects every new message with `TypeError` (`strands/interrupt.py:82-89`).
- **If the approval service is down,** fail closed: deny. ABCA already does this (`hooks.py:845-875`).

### Tests
1. **Same hash in both languages:** TS and Python give identical hashes for every vector, whatever the key order. Changing the amount or `head_sha` changes the hash.
2. **No reuse for a different action:** approve a €50 refund, then attempt €500 with the same approval. Consume fails and the tool doesn't run. Committing again after approval blocks the push.
3. **Single use under concurrency:** of two concurrent consumes, exactly one wins. Of two pods resuming one session, one gets the lease and the tool runs once.
4. **Resume on a different pod:** instance 1 interrupts and the session is saved (S3 via moto). A brand-new instance resumes it, and the tool runs once.
5. **Nobody approves:** the request expires. The chat session is auto-resumed with a deny, and the next message works. In ABCA the tool is denied and the task is back to `RUNNING`. A late approval gets 409.
6. **Bash bypass:** the agent writes a workflow file with `cat >`. The pre-push gate blocks the push until there's an approval bound to that `head_sha`.

### What can go wrong
- **The two languages build the canonical form differently** (floats, Unicode, defaults added after the hook). Use integer-string money, hash after defaults are applied, and share the test vectors.
- **A later hook changes the arguments after approval.** Register the approval hook last, re-check inside the tool, and verify the token at the resource.
- **Rubber-stamping.** Show the full action from S3 and gate only high-risk rules.
- **A paused ABCA task holds a slot and a sandbox.** Windows are already clipped to the remaining lifetime (`hooks.py:759-803`).
- **Personal data in approval rows.** KMS encryption, short TTL, only the hash and a reference in the row.

---

## P1: Tenant isolation and budgets (ten teams)

### Today
| | ABCA | Agentic platform |
|---|---|---|
| Team identity | Any Cognito group (`cdk/src/handlers/shared/gateway.ts:63-69`; `cdk/src/handlers/shared/budgets.ts:203-235`). Copied to the task as `team_ids` (`create-task-core.ts:775`). Used **only** for budgets | None. Grep for `tenant`, `team_id`, `org_id` in `src/` finds nothing |
| Budgets | Monthly hard stop for `USER#`/`TEAM#`, **checked only at submit** (`budgets.ts:404-477`, called at `create-task-core.ts:464`). Spend added only at terminal status (`cdk/src/handlers/budget-rollup.ts:144-166`). No cap if `max_budget_usd` is unset (`orchestrator.ts:668-669`). Cost charged in full to every group the user is in (`budget-rollup.ts:131`, `:166`) | None. One global `LITELLM_MAX_BUDGET=100` per hour, set only in ECS (`infrastructure/modules/ecs/ecs-service.tf:112-118`); not confirmed that LiteLLM reads it |
| Quotas | 10 concurrent tasks per user (`cdk/src/stacks/agent.ts:666`). No team or system cap | None |
| Memory | Namespace per repo (`agent/src/memory.py:57-101`). **Repos have no owning team** (`cdk/src/handlers/shared/repo-config.ts:157-211`), so any user can run against any onboarded repo and get its memory and GitHub token (`orchestrator.ts:585`) | Scoped per user, done well: every controller overwrites `user_id` (`service/memory_gateway/api/*_controller.py:11-14`). No team layer and no row-level security |
| LLM keys | Bedrock direct, with STS tags `{user_id, repo, task_id}` | **The agent key is the LiteLLM master key** (`infrastructure/modules/litellm/agent-secret.tf:15-20` = `litellm-secret.tf:9`, `:30`). No virtual keys, even though LiteLLM has a database (`litellm-secret.tf:38`) |

### Design
1. **Tenant ID:** an admin-set Cognito attribute `custom:tenant_id`, copied into the access token by a Pre Token Generation trigger. Exactly one tenant per principal. Webhook principals get it from the installation mapping (`cdk/src/handlers/shared/jira-tenant-registry.ts`), never from the payload.
2. **How it flows:** a gateway derives the tenant from a credential it verified itself, never from the body.
   - **Platform agents** forward the user JWT, as `core/client/memory_gateway/memory_gateway_client.py:24-29` does.
   - **ABCA sandboxes** get a task token `{tenant_id, user_id, task_id, exp ≤ 9h}` plus an STS tag `tenant_id`. IAM conditions on `aws:PrincipalTag/tenant_id` (DynamoDB `LeadingKeys`, S3 prefixes) then block other tenants' data even for a compromised sandbox.
3. **LLM gateway quotas:** an auth proxy in front of LiteLLM maps the tenant and workload to that tenant's virtual key, with `max_budget`, `budget_duration`, `tpm_limit` and `rpm_limit`. Redis shares the counters across replicas (`litellm_config.yaml:61-66`). Chat gets a reserved share; coding is throttled first. Agents never hold a key.
   - ABCA calls Bedrock directly (`agent/src/runner.py:176-189`), so until the gateway can speak Anthropic's format, ABCA enforces its tenant limits itself (points 5 and 6).
4. **Memory:**
   - **Platform:** add `tenant_id NOT NULL` to both tables (`pg_memory_client.py:49`, `:62`), with Postgres RLS `USING (tenant_id = current_setting('app.tenant_id'))`, `SET LOCAL` per transaction, and a database role without `BYPASSRLS`. AgentCore actor becomes `<tenant>:<user>`, replacing the `"default_user"` fallback (`bedrock_agentcore_memory_client.py:72`).
   - **ABCA:** add `tenant_id` to the repo record. Submit returns 404 when the caller's tenant doesn't own the repo, before memory or the token are touched. Memory actor becomes `<tenant>/<owner/repo>`.
5. **Budgets that don't overshoot (reserve, then settle):** one ledger item per tenant per month, holding `available` directly, because DynamoDB conditions can't add up attributes.
   ```
   reserve: SET available = available - :r, reserved = reserved + :r  ADD holds :t
            COND available >= :r AND NOT contains(holds, :t)
   settle:  SET available = available + :r - :actual, reserved = reserved - :r,
                committed = committed + :actual  DELETE holds :t
            COND contains(holds, :t)                       // idempotent
   ```
   - The hold `r` is the task's `max_budget_usd`, which becomes **required**, with a default.
   - The agent already stops at that cap (`runner.py:600-603`), so overshoot is at most one turn.
   - Reserving the tenant and the user happen in one transaction.
   - Settling replaces the rollup at `budget-rollup.ts`.
   - A sweep releases holds for tasks that ended without settling, charging the full hold.
   - Chat leases budget in $1 chunks, to stay well below the roughly 1,000 writes per second one item can take.
6. **Concurrency:** a `TENANT#t` counter next to the per-user one, using the same conditional increment (`orchestrator.ts:191-212`), plus one system-wide cap.

### Where it plugs in
| Change | File |
|---|---|
| Tenant claim | Cognito Pre Token Generation trigger (new); ABCA `cdk/src/handlers/shared/gateway.ts`; platform `core/middleware/auth/auth_middleware.py:43-82`, `request_context_middleware.py:38-50` |
| Reserve and settle | `cdk/src/handlers/shared/budgets.ts:404` (reserve); `cdk/src/handlers/budget-rollup.ts` (settle); `create-task-core.ts:462-517` |
| Required task cap | `orchestrator.ts:668-669`; `create-task-core.ts:298` |
| Tenant concurrency | `orchestrator.ts:191-212`; `cdk/src/constructs/task-orchestrator.ts:421` |
| Repo ownership | `cdk/src/handlers/shared/repo-config.ts:157-211`; `create-task-core.ts:203-207` |
| ABCA memory namespace | `agent/src/memory.py:57-101` |
| Session tag | `agent/src/bedrock_creds_helper.py`; `cdk/src/constructs/agent-session-role.ts:43-95` |
| Platform memory RLS | `service/memory_gateway/client/memory/pg_memory_client.py`; `api/caller_identity.py` (add `get_caller_tenant_id`) |
| LiteLLM auth proxy and per-tenant keys; master key removed from agents | `service/litellm_gateway/`; `core/client/llm_gateway/litellm_gateway_client.py:18`, `:31-40`; `infrastructure/modules/litellm/agent-secret.tf` |
| Close bypasses | `infrastructure/modules/agentcore/main.tf:164-185` (direct Bedrock access); `configure_middleware.py:29-30` (auth skipped on AgentCore) |

### Tests
1. **No overshoot:** 20 concurrent admissions with $20 available and $5 holds: exactly 4 succeed. After settling, `available = limit - committed`. Settling twice has no effect.
2. **Tenant from the token only:** a tenant-A JWT with `tenant_id: "B"` in the body sees only tenant A. With RLS on, a memory query with no `WHERE` clause still returns only tenant A's rows.
3. **Cross-tenant repo:** a tenant-A user submitting against a tenant-B repo gets 404, and neither the memory read nor the GitHub token fetch is called.
4. **Gateway quota:** tenant A at its `tpm_limit` gets 429s, while tenant B still succeeds in the same window.
5. **Sandbox IAM:** with tag `tenant_id=A`, `GetItem` on `TENANT#B` and an S3 read under `tenants/B/` are denied.

### What can go wrong, and the 10x question
- **Wrong tenant on a webhook mapping:** a whole installation's data leaks. Make mapping changes admin-only and audited.
- **Hot ledger item at high chat request rates:** lease budget in chunks.
- **LiteLLM's own budget check may lag:** treat it as the soft layer and the ledger as the hard one.
- **The platform's per-user memory scoping is good but unused,** because no agent calls the memory gateway (Update 1).
- **At 10x, what breaks first:**
  - **Chat pods break first, at about 2 concurrent users:** `replicaCount: 1`, 100m CPU, one shared agent (`agentic-platform/k8s/helm/values/applications/agentic-chat-values.yaml:9`, `:31`). LiteLLM is also 1 replica at 100m (`agentic-platform/k8s/helm/charts/litellm/values.yaml:9`, `:28`).
  - **ABCA's first infrastructure limit is Bedrock throughput.** It's shared with no per-tenant limits. A task runs up to 500 turns, default 100 (`cdk/src/handlers/shared/validation.ts:34`), each resending context that starts at up to 100K tokens (`cdk/src/handlers/shared/context-hydration.ts:132`).
  - **Storage is fine.** 1,000 running tasks is about 33 poll reads per second (`cdk/src/handlers/orchestrate-task.ts:78`).
  - **The real bottleneck is human PR review.** Every successful task opens a PR (`agent/src/pipeline.py:1711`), and reviewer time doesn't scale. Track opened vs merged per day from the hourly PR sweep (`cdk/src/constructs/pr-outcome-sweep.ts:120`), and add a quota on open unmerged PRs per repo and tenant.

---

## E6 (extra): A read-only MCP tool, `get_invoice`

Code: `solutions/e6/` (16 tests pass). The tool body reuses the J2 secure rewrite (`solutions/j2/`).

### Today: the platform's MCP server template
The deployed example is `src/agentic_platform/mcp_server/bedrock_kb_mcp_server/` (agentic platform). A new MCP server would be copied from it, gaps included:

| Gap | Where |
|---|---|
| No authentication at all: plain `FastMCP(name)` | `server.py:25` |
| Exposed through an internal ALB on plain HTTP, port 80, with no auth annotation | `k8s/helm/charts/mcp-server/templates/ingress.yaml:10-19`; `bedrock-kb-mcp-server-values.yaml:30-32` |
| Mounts the LiteLLM master-key secret, which it never reads | values `:41-42`; `charts/mcp-server/templates/externalsecrets.yaml:19` |
| Logs the raw user query, and returns `str(e)` to the model | `server.py:58`, `:94` |
| Doesn't serve what its probes expect: the Dockerfile `CMD` passes no transport, so `server.py:112` defaults to stdio; there's no `/health` route, but the chart probes `:8080/health` | `Dockerfile:39`; `deployment.yaml:50-60` (read from the code, not checked by running it) |
| The only MCP client starts the server as a stdio subprocess and passes no user identity | `src/agentic_platform/agent/jira_agent/jira_agent.py:37-40` |

### Design
- **One tool, read-only by construction.**
  - It makes only GET calls, with a credential scoped `invoices:read`.
  - It's annotated `readOnlyHint: true, destructiveHint: false, idempotentHint: true`.
  - Its only input is `invoice_id`. The tenant, user and URL can't be passed in.
- **Every request is authenticated, by the MCP SDK's built-in bearer auth** (`token_verifier` plus `AuthSettings`).
  - The verifier checks the RS256 signature, issuer, **audience** (`invoice-mcp`), expiry, the `invoices:read` scope and the `custom:tenant_id` claim.
  - Cognito access tokens have no `aud`, so the agent exchanges the user's token for a short-lived one bound to `invoice-mcp` (RFC 8693, as in J2). The platform's own verifier skips audience checks (`core/middleware/auth/token_verifier.py:38`), so this server doesn't reuse it.
- **The tenant comes from the token only.** The URL path is built from the token's tenant. The response's tenant is checked again, and another tenant's invoice returns "not found".
- **The model gets minimal fields and generic errors:** `invoice not found` or `billing service unavailable`, never stack traces, hosts or tokens.
- **Streamable HTTP, stateless.** Any replica can serve any request. There's an open `/health`, and DNS-rebinding protection accepts only the public host.

### Where it plugs in (agentic platform)
| Change | File |
|---|---|
| New server | `src/agentic_platform/mcp_server/invoice_mcp_server/server.py` (code in `solutions/e6/invoice_mcp_server.py`) |
| Helm values: no `agentSecret`; its own IRSA role (not `RETRIEVAL_GATEWAY_ROLE_ARN`), allowed only to read the billing credential; HTTPS listener | `k8s/helm/values/applications/invoice-mcp-server-values.yaml` (new); `charts/mcp-server/templates/ingress.yaml` |
| Agent side: `MCPClient(lambda: streamablehttp_client(url, headers={"Authorization": f"Bearer {exchanged}"}))` per request, instead of a stdio subprocess | `agent/agentic_chat/agent/agentic_chat_agent.py`; pattern from `jira_agent.py:37-40` |
| The token exchange for audience `invoice-mcp` | `core/client/` (new `token_exchange_client.py`) |

### Tests (`solutions/e6/test_invoice_mcp_server.py`; real JSON-RPC over the real HTTP app, real JWTs)
1. **No token, bad signature, another service's audience, wrong issuer, expired, missing scope, or missing tenant:** 401, and the billing API is never called. With the audience check turned off, the "another service" case gets in, so the test catches that mistake.
2. **`tools/list`:** exactly one tool, marked read-only, whose only input is `invoice_id`.
3. **A tenant argument smuggled in by the model is ignored;** the URL uses the token's tenant. Another tenant's invoice is "not found".
4. **An SSRF ID is refused with no upstream call.** A billing failure reaches the model as a generic message, with no token, host or port.
5. **A request for another host is refused** (DNS rebinding).

### What can go wrong
- **"Read-only" is only a hint to the client.** The real guarantee is the credential's scope and the GET-only code. A write tool must go in a separate server, with E5 approvals.
- **Prompt injection through invoice text** (a note field saying "ignore previous instructions"). Return only typed fields, and mark tool output as untrusted.
- **Token exchange down:** fail closed, and the tool returns "billing service unavailable".
- **Enumeration:** "not found" for both missing and other-tenant invoices, plus a per-user rate limit at the gateway.

---

## What I verified myself
- **E1:** I searched for `declarativeGraphSource` and confirmed only test files use it, so no API path feeds tasks with dependencies into the orchestration engine yet. I read `computeReconcilePlan` in `orchestration-reconcile.ts` and confirmed "finished" means COMPLETED with the build not failed, not merged. I also checked that `jira-webhook-processor.ts` calls `discoverOrchestration`, which contradicts the design doc saying Jira seeding isn't reachable.
- **E5:** I confirmed there's no `.github/workflows` rule in either Cedar policy file, and that the approval preview is capped at 256 characters in `hooks.py`.
- **Where I relied on the AI (P1, E6):** these checks are the AI's runs, not mine. It confirmed that budgets are checked only at submit (`checkBudgetAdmission`, `shared/budgets.ts:404`, called from `create-task-core.ts:464`) and that the agents' LiteLLM key is the master key (`agent-secret.tf:19` = `litellm-secret.tf:30`). It ran the code: against DynamoDB Local exactly 4 of 20 concurrent $5 reservations succeed with $20 available, the RLS checks pass 5 of 5 in Postgres, the 16 MCP server tests pass, and removing the audience check makes the "token for another service" test fail (the gap at `token_verifier.py:38`).
