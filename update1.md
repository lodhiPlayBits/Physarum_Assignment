# Update 1: Understand (U1, U2, U3)

Code read:
- **ABCA:** `main` at `681770d5` (4 Dec 2026). It wasn't pinned, so this is the commit I read.
- **Agentic platform:** pinned `d94cc2f`.

Paths are relative to each repo root. Line numbers refer to these commits. Where the docs and the code disagree, I go with the code (see "Doc vs code").

---

## U1: `bgagent submit --repo X --task "fix the typo in the README"` → PR

### 1. Submit and the checks run before compute is spent

| # | Check | Where |
|---|---|---|
| 1 | CLI validates the flags. With `--repo` and no `--workflow`, it sends `workflow_ref = coding/new-task-v1` explicitly; otherwise the server would default to a repo-less workflow and open no PR | `cli/src/commands/submit.ts:111-188`, `:215-226` |
| 2 | Cognito ID token loaded or refreshed, then `POST /tasks` with an optional `Idempotency-Key` header | `cli/src/api-client.ts:127-129`, `:203-209`; `cli/src/auth.ts:197-216` |
| 3 | WAF: managed rule sets, plus 1000 requests per IP | `cdk/src/constructs/task-api.ts:510`, `:551`, `:567-572` |
| 4 | Stage throttle: 60 requests/s, burst 100 | `task-api.ts:463-464` |
| 5 | Cognito authorizer on `POST /tasks` | `task-api.ts:593`, `:934` |
| 6 | Handler: `sub` present, body is JSON, then calls `createTaskCore` | `cdk/src/handlers/create-task.ts:37-58` |
| 7 | Workflow ref is valid and resolves; model is on the allow-list; repo is `owner/repo` | `cdk/src/handlers/shared/create-task-core.ts:151-190` |
| 8 | **Repo onboarded:** one GetItem on RepoTable, `status = active` required, else 422 | `create-task-core.ts:203-207`; `shared/repo-config.ts:157-185` |
| 9 | Field checks: description, turns 1–500, budget 0.01–100, attachments, approval settings | `create-task-core.ts:257-394` |
| 10 | **Idempotency:** query `IdempotencyIndex`. Same user gets the existing task back; a different user gets 409 | `create-task-core.ts:400-456` |
| 11 | **Monthly budget** hard stop, user and team; fails closed if the check errors | `create-task-core.ts:462-517`; `shared/budgets.ts:404-475` |
| 12 | **Bedrock Guardrail** screen on the description; fails closed if the guardrail call errors | `create-task-core.ts:521-543` |
| 13 | Write the task as `SUBMITTED` (conditional on the ID being new), then async-invoke the orchestrator | `create-task-core.ts:828-832`, `:877-896` |

The order runs from cheapest to most expensive:
- Idempotency comes before the budget check, so a valid replay still works after the budget is used up.
- The budget check comes before the guardrail, so a blocked user never causes a Bedrock call.

### 2. Orchestrator (`cdk/src/handlers/orchestrate-task.ts`)

A Lambda Durable Function (`:592`). Each step is checkpointed.

| Step | What it does | Where |
|---|---|---|
| `load-task`, `load-blueprint` | Read the task row and the per-repo config | `:88-107` |
| `admission-control` | Re-read the status, then conditionally increment `active_count < max` (deployed max 10). At the cap: `QUEUED`, not failed | `:112-150`; `shared/orchestrator.ts:191-212`; `cdk/src/constructs/task-orchestrator.ts:421` |
| `pre-flight` | Check GitHub reachability and token permissions before any session starts | `:156-186` |
| `hydrate-context` | `SUBMITTED → HYDRATING`: issue, memory, prompt, guardrail | `:191-200`; `orchestrator.ts:579` |
| `start-session` | Resolve the compute strategy (AgentCore, ECS or MicroVM), start, then `HYDRATING → RUNNING` | `:203-398`, transition at `:268` |
| `await-agent-completion` | `waitForCondition`: every 30s, read the task row from DynamoDB; at most 1020 polls (about 8.5h); no compute charged between polls | `:469-560`; `orchestrator.ts:957-1027` |
| `finalize` | Accept the terminal status the agent wrote, or `FAILED` (heartbeat lost) or `TIMED_OUT`; release the slot once | `:562-589`; `orchestrator.ts:1036-1258` |

### 3. Agent (`agent/src/pipeline.py`)

| Stage | Where |
|---|---|
| `POST /invocations` starts a background thread; a heartbeat thread writes every 45s, only while `RUNNING` | `agent/src/server.py:748`, `:226-245`; `agent/src/task_state.py:90-101` |
| `write_running` / `write_heartbeat` | `pipeline.py:1193-1194` |
| `setup_repo`: clone, branch, push preflight, baseline build | `pipeline.py:1402`; `agent/src/repo.py:664` |
| Agent step: `run_agent` with `max_turns` and `max_budget_usd` | `pipeline.py:1485`; `agent/src/runner.py:600-603` |
| `ensure_committed` → `verify_build` → `verify_lint` → **`ensure_pr`** | `pipeline.py:1647`, `:1652`, `:1709`, `:1711`; `agent/src/post_hooks.py:658` |
| Outcome decided by the agent (status, then a delivery gate) | `pipeline.py:1760`, `:1780`, `:849-918` |
| Memory, then `write_terminal`, conditional on a non-terminal status so it can't overwrite a cancel | `pipeline.py:1806`, `:1943`; `task_state.py:340` |

### 4. State and failure handling

- **Where state lives:** DynamoDB.
  - Tasks table: the source of truth. Every transition is conditional (`#status = :fromStatus` plus an allowed-transitions table, `orchestrator.ts:221-286`).
  - TaskEvents: audit log.
  - UserConcurrency: counters.
  - Durable-execution checkpoints: 9h timeout, 14 days retention (`task-orchestrator.ts:38-41`).
- **(a) The agent dies:**
  - AgentCore and MicroVM: no heartbeat for more than 240s, after a 120s grace period (`shared/agent-heartbeat.ts:23-36`), gives `FAILED` and releases the slot.
  - ECS: the heartbeat check is disabled by design (`orchestrator.ts:102-137`). It relies on `DescribeTasks`; a hung container waits the full ~8.5h.
  - Work is never resumed. Pushed commits stay on GitHub, but the task is still `FAILED`.
- **(b) The orchestrator Lambda dies:**
  - Durable execution replays from the last checkpoint. Steps re-read the status and `start-session` detects an already-registered session.
  - The increment in `admission-control` isn't idempotent if the crash happens before the checkpoint. The drift is corrected by the 15-minute concurrency reconciler.
- **(c) The task gets stuck:** the stranded-task reconciler (every 5 min) **fails**, never resumes:
  - `SUBMITTED` / `HYDRATING` after 20 min
  - `AWAITING_APPROVAL` after 2h (`reconcile-stranded-tasks.ts:43-60`)
  - `QUEUED` after 24h (`reconcile-admission-queue.ts:81`)
  - An alarm fires at 3 orchestrator errors (`task-orchestrator.ts:838-844`).

### 5. Limits and where the code enforces them

| Type | Limit | Enforced at |
|---|---|---|
| Rate | 60 requests/s (burst 100); WAF 1000 requests per IP. **No per-user submit rate limit.** | `task-api.ts:463-464`, `:567-572` |
| Budget | Monthly hard stop, user and team, **checked at submit only**. Spend is added only when a task becomes terminal. | `create-task-core.ts:462-517`; `budget-rollup.ts:65-73` |
| Per task: turns | 1–500, default 100 | `create-task-core.ts:289`; `validation.ts:34`; `orchestrator.ts:855`; `runner.py:600` |
| Per task: cost | 0.01–100. **No default; if unset, no dollar cap.** | `create-task-core.ts:298`; `orchestrator.ts:669`; `agent/src/config.py:692` |
| Per task: prompt | 100K tokens (estimated) | `context-hydration.ts:132`, `:1384-1397` |
| Per task: approvals | Approval-gate cap, default 50 | `create-task-core.ts:208-247`; `agent/src/hooks.py:736` |
| Concurrency | 10 per user, queued when full; **no system-wide cap** | `orchestrator.ts:191-212`; `task-orchestrator.ts:421` |
| Duration | AgentCore 8h lifetime and 8h idle; MicroVM 8h; poll window ~8.5h; durable execution 9h | `cdk/src/stacks/agent.ts:862-863`; `lambda-microvm-strategy.ts:724`; `orchestrate-task.ts:78-82`; `task-orchestrator.ts:38` |
| Tool policy | Cedar in PreToolUse, deny if the engine errors.<br>Hard deny: `rm_slash`, git internals, `drop_table`, writes on read-only tasks.<br>Soft deny (human approval): force push, protected branch, `.env`, credentials | `hooks.py:641`, `:668-685`; `agent/policies/hard_deny.cedar:22-64`; `soft_deny.cedar:39-98` |
| Network | Private subnets, VPC endpoints; security group allows **443 to any IPv4**; DNS firewall catch-all is **ALERT** (observation mode hard-coded) | `agent-vpc.ts:217-240`; `dns-firewall.ts:134-150`; `agent.ts:572`; `network.ts:63` |

---

## U2: "Summarise what we discussed yesterday" through `agentic_chat`

Paths are under `src/agentic_platform/`.

| Layer | File | Reality |
|---|---|---|
| Thin server | `agent/agentic_chat/server.py` | Middleware (`:24`), `/invoke` (`:26-33`), `/stream` as SSE (`:36-68`) |
| "Business logic" | `agent/agentic_chat/controller/agentic_chat_controller.py` | One **module-level agent** (`:13`), forwarded to (`:16-26`) |
| Agent | `agent/agentic_chat/agent/agentic_chat_agent.py` | Strands `Agent` on LiteLLM, tool: `calculator` (`:24-46`). Passes on only the message text (`:51-52`, `:68-71`) |

**Identity:**
- `AuthMiddleware` verifies the Bearer JWT against the Cognito JWKS (`core/middleware/auth/auth_middleware.py:43-52`, `:71-82`; `token_verifier.py:25-34`).
- `RequestContextMiddleware` copies it into context variables (`request_context_middleware.py:38-50`).
- Auth is skipped when `ENVIRONMENT=agentcore` (`configure_middleware.py:29-30`). With `local`, a mock user is used (`auth_middleware.py:104-121`).
- **After the middleware, nothing in `agentic_chat` uses the identity.**

**History:**
- **No agent calls the memory gateway at this commit.** A repo-wide grep finds `MemoryGatewayClient` only in its definition, the AGENTS.md guides and tests.
- Helm sets `MEMORY_GATEWAY_ENDPOINT` for agentic-chat (`k8s/helm/values/applications/agentic-chat-values.yaml:58`), and no agent code reads it.
- Git history: `diy_agent` and `pydanticai_agent` called it. They were deleted in `75ba436` and `ad3a286`, and the replacements never called it.
- The only "history" is Strands' `Agent.messages`, a list on the one shared agent object (sliding window of 40). So:
  - **all users on a pod share one conversation**, a cross-user leak
  - it's lost on restart and differs between pods
  - `session_id` is only echoed back
  - a second simultaneous request on a pod gets `ConcurrencyException`
- This was read from Strands 1.23.0 (`uv.lock`). The Dockerfile installs `strands-agents>=0.1.6` unpinned.

**Sent to the model (OpenAI-style request to `{LITELLM_API_ENDPOINT}/v1`):**
- `model = anthropic.claude-sonnet-4-20250514-v1:0` (`core/models/model_config.py:15`)
- `messages` = the pod's shared history plus the new user message
- `tools = [calculator]`
- `stream: true`, 30s timeout
- **No system prompt.** `SYSTEM_PROMPT` in `prompt/agentic_chat_prompt.py:4` is never imported or passed in.
- **No user ID, no session ID**
- Auth is `Bearer LITELLM_KEY`, static from the environment (`core/client/llm_gateway/litellm_gateway_client.py:18`, `:31-40`). `get_auth_token` is imported but unused (`:11`).

**Gateways instead of cloud credentials:**
- The EKS agent role has exactly one permission: `secretsmanager:GetSecretValue` on `agent_secret_arns` (`infrastructure/modules/irsa/agent.tf:36-47`). Bedrock, RDS and Redis access belong to the gateway roles (`irsa/litellm.tf:11-15`, `:80-106`).

| Gains | Costs (at this commit) |
|---|---|
| A compromised agent pod has no AWS data-plane access | **The agent's key is the LiteLLM master key.** `agent-secret.tf:19` and `litellm-secret.tf:30` build the same string, so any agent has admin rights on the gateway |
| Model catalog and routing in one place (`litellm_config.yaml`) | **The user's identity isn't forwarded to the LLM gateway**, so no per-user spend, limits or audit. The memory gateway *does* forward the JWT and scope by user (`memory_gateway_client.py:24-29`; `service/memory_gateway/api/caller_identity.py:15-21`) |
| Per-user isolation enforced by the server (memory gateway) | No budgets or rpm limits configured (`litellm_config.yaml:57-59`) |
| One endpoint for any framework | Extra hop; LiteLLM (and Redis) is a single point of failure; only features common to the OpenAI format get through |
| — | Not applied everywhere: the AgentCore runtime role grants `bedrock:InvokeModel` on all foundation models (`infrastructure/modules/agentcore/main.tf:164-185`) |

---

## U3: Running both

```
                    ┌──────────────── SHARED ─────────────────────────────────────┐
  Users ──JWT──▶    │ Identity (one IdP)   LLM gateway (per-workload keys,        │
                    │ Guardrails           user+task tags, rpm/$ per key)          │
                    │ Budget ledger        Memory service (separate namespaces)    │
                    │ Observability (OTel) Read-only MCP tools                     │
                    └─────────▲─────────────────────────────────────▲─────────────┘
                              │ task-scoped token                   │ user JWT
        ┌─────────────────────┴──────────────┐   ┌──────────────────┴──────────────┐
        │ ABCA (separate)                     │   │ Agent platform (separate)        │
        │ orchestrator + task tables          │   │ chat agent pods (EKS)            │
        │ sandboxes run UNTRUSTED repo code   │   │ per-request agent + session      │
        │ GitHub creds, Cedar, DNS firewall   │   │ conversation data (PII)          │
        │ own VPC                             │   │ own VPC / cluster                │
        └─────────────────────────────────────┘   └──────────────────────────────────┘
```

**Share:**
- Identity: both use Cognito; groups = teams.
- LLM gateway, with per-workload keys.
- One budget ledger: ABCA has user and team budgets; the platform has none.
- Guardrails.
- Tracing.
- The memory *service*.
- Read-only tools.

**Keep separate:**
- Sandboxes and their network.
- The orchestrator and task state.
- GitHub credentials and Cedar policy.
- Memory *namespaces and write paths*.
- Gateway keys.

**How ABCA calls Bedrock today:**
- Claude Code with `CLAUDE_CODE_USE_BEDROCK=1` (`agent/src/runner.py:176-189`).
- Signed with per-task SessionRole credentials carrying STS tags `{user_id, repo, task_id}`, for cost attribution (`agent/src/bedrock_creds_helper.py`; `cdk/src/constructs/agent-session-role.ts:43-95`).
- The compute roles have `bedrock:InvokeModel*` directly (`agent.ts:1005-1006`).
- Cost is known only at the end (`runner.py:733`).

**What ABCA would gain from the gateways:**
1. Live spend, with the option to stop or reserve budget mid-task. That fixes the overspend from tasks submitted at the same time.
2. One model catalog and fallback, instead of per-image pins (`runner.py:182`).
3. No Bedrock permission in the sandbox, only a scoped, revocable key.
4. One throughput limiter for both systems.
5. Read-only access to chat context through user-scoped memory.

**What would be hard:**
1. Claude Code speaks Bedrock with SigV4, not OpenAI format. It would need an Anthropic-compatible endpoint on the gateway that supports streaming tool use, caching and long contexts. That's unverified for the deployed LiteLLM.
2. Today's per-task STS attribution would be lost unless the gateway issues per-task keys or accepts signed headers.
3. A sandbox isn't a user. It needs a task-scoped token for up to 8h; Cognito tokens last about 1h.
4. Networking: ABCA's VPC and DNS allowlist on one side, an in-cluster `http://litellm.default.svc.cluster.local:80` on the other.
5. Long, token-heavy tasks multiply any gateway latency.
6. Memory models differ: ABCA is per repo and shared across users; the platform is per user and session.

**The two biggest risks:**
1. **The trust boundary collapses.** ABCA agents read untrusted repos, and egress isn't enforced (DNS observation mode, 443 to anywhere). If they hold the shared gateway key, which today is the master key, one injected repo can steal it and gain admin over chat's model access. If they can write to shared memory, they can plant prompt injections that chat users later receive.
   *Mitigation:* scoped per-task keys, coding agents read-only on chat memory, DNS `BLOCK` mode, separate network.
2. **Noisy neighbour and a single point of failure.** Long coding tasks can exhaust shared gateway or Bedrock capacity, and chat latency suffers. One gateway outage stops both systems.
   *Mitigation:* per-workload quotas or pools with chat given priority, circuit breakers, ABCA falling back to direct Bedrock access with the session role.

---

## Doc vs code

| Doc says | Code does | Evidence |
|---|---|---|
| ORCHESTRATOR.md: "Rate limiting: 10 tasks/hour per user", rejected at submit | Not implemented | No sliding-window or per-hour limit in `cdk/src/handlers`; only `get-pending.ts` and `nudge-task.ts` have per-minute limits |
| ORCHESTRATOR.md: system-wide concurrency check, `SystemConcurrency` item | Not implemented | grep for `SystemConcurrency`, `system_concurrency`, `SYSTEM_MAX` in `cdk/src` and `agent/src` finds nothing |
| Finalization has a GitHub fallback ("PR exists? commits?") and an outcome table | `finalizeTask` never calls GitHub; the outcome is decided in the agent, and the orchestrator accepts the terminal status written | `orchestrator.ts:1163-1226`; `pipeline.py:699`, `:849` |
| The orchestrator polls with `invoke_agent_runtime` every 30s (sequence diagram) | It polls the DynamoDB task row | `orchestrator.ts:957-1027` |
| Stuck-task scanner "either resumes or fails" | Only fails | `reconcile-stranded-tasks.ts:19` |
| AgentCore idle timeout 15 min | 8h | `agent.ts:862` |
| Hydration timeout 2 min | No overall timer; 30s per GitHub call; 60s Lambda timeout | `context-hydration.ts:133`; `task-orchestrator.ts:50` |
| DLQ for tasks that exhaust retries | None on the orchestrator or task API | No `deadLetterQueue`/`onFailure` in `task-orchestrator.ts` or `task-api.ts` |
| Guardrail screening is fail-closed | Fail-closed on errors, but **skipped** if `GUARDRAIL_ID`/`VERSION` is unset; the onboarding gate is likewise skipped if `REPO_TABLE_NAME` is unset | `create-task-core.ts:106-107`, `:521`; `repo-config.ts:159-162` |
| Platform Figure 2: the chat agent uses the memory gateway | No agent calls `MemoryGatewayClient` | Repo-wide grep; `git show 75ba436`, `ad3a286` |
| Platform AGENTS.md: "no direct IAM roles on agents" | True on EKS; the AgentCore runtime role has direct Bedrock invoke | `agentcore/main.tf:164-185` |

**Other gaps the docs don't mention:**
- The budget can be overspent: spend is rolled up only at terminal status and checked only at submit.
- A failed orchestrator invoke is logged and swallowed, yet the user still gets a 201 (`create-task-core.ts:890-895`).
- The stranded reconciler releases a concurrency slot even for `SUBMITTED` tasks that may never have taken one (`reconcile-stranded-tasks.ts:292-317`).

---

## What I verified myself
