# Take-home context (handoff for a new session)

Read this first. It summarises the assignment, the setup, what's done, and what was found, so a new
session doesn't have to re-trace the code. Last updated: 9 Dec 2026.

## The assignment
Physarum final-round take-home. Two AWS sample repos:
- **ABCA:** a background coding agent. A task goes to an isolated sandbox, which opens a PR.
- **Agentic Platform:** runs chat agents through LLM, memory and retrieval gateways.

**Deadline: Wed 9 Dec 2026, 6:00 PM IST.** Submit as 3 replies in the same email thread, one per
update. Each reply contains:
1. The answers: short, specific, with real file:line references.
2. The AI chats, unedited (`/export`).
3. A "What I verified myself" note, **written by the user, not the AI**.

| Update | Questions | Status |
|---|---|---|
| 1 Understand | U1 trace a coding task; U2 trace a chat message; U3 what to share between the systems | **Done:** `update1.md`. The user still has to write "What I verified myself" and send it. |
| 2 Extend | **E1 (required):** task B depends on task A and starts from A's branch. Where the dependency is stored, what "A done" means, A fails, cycles, no double start. Pick one of E2–E6 and one of P1/P2/D1/D2. Each answer: where it plugs in (files and interfaces), data/API changes, tests, what can go wrong | Not started |
| 3 Judge AI work | **J1 (required):** critique "add depends_on, scan all tasks every minute, start any whose deps are COMPLETED" (scale, races, ambiguous COMPLETED, 3 tests, keep vs change). Pick J2 (security flaws in a URL-building tool) or J3 ("40 tests pass" but all mocked). Reflection of at most 5 lines | Not started |

E2–E6:
- E2: GitLab as a task source
- E3: one task across several repos
- E4: more metrics
- E5: human approval before a risky action
- E6: a read-only MCP tool, `get_invoice`

P1/P2/D1/D2:
- P1: tenant isolation and budgets
- P2: tracing one request across services
- D1: developer setup (`mise.toml` / `Makefile`)
- D2: AGENTS.md and quality gates

Earlier suggested picks: E5 or E4; D1; J2. The user hasn't decided.

## Setup
```
/home/ubuntu/takehome/new/
  abca/               main @ 681770d5 (4 Dec 2026). Not pinned by them, so cite this commit.
  agentic-platform/   pinned @ d94cc2f. MUST stay on this commit.
  update1.md          Update 1 answers
  CONTEXT.md          this file
```
Nothing is installed or deployed, and nothing needs to be. The work is reading code.
Strands 1.23.0 source (the `uv.lock` version) was downloaded to the session scratchpad for reading only.

## Working rules the user set
- **Don't trust the docs; prove claims from the code** (grep, file:line).
- Short, specific answers beat essays.
- The user writes "What I verified myself". The AI must not write it as if the user did the checks.
- Explain things in plain language when asked; the user has to defend every answer on the call.

## Key findings so far (all verified in code)

### ABCA
- **Submit path:** `cli/src/commands/submit.ts` → `POST /tasks` → `cdk/src/handlers/create-task.ts` →
  `shared/create-task-core.ts` (onboarding `:203`, idempotency `:400-456`, budget `:462-517`,
  guardrail `:521-543`, write `SUBMITTED` `:828`, async-invoke orchestrator `:877-896`).
- **Orchestrator:** `cdk/src/handlers/orchestrate-task.ts`, a durable Lambda. Steps:
  admission (`orchestrator.ts:191`, 10 per user, queued when full), pre-flight, hydrate,
  start-session (`:268` → RUNNING), poll DynamoDB every 30s (`orchestrator.ts:957`), finalize (`orchestrator.ts:1036`).
- **Agent:** `agent/src/pipeline.py`: setup_repo `:1402`, run_agent `:1485`, ensure_pr `:1711`,
  outcome decided in the agent `:1760`/`:1780`, `write_terminal` `:1943` (conditional).
- **Doc vs code mismatches:**
  - There is **no system-wide concurrency cap** and **no 10/hour rate limit**.
  - **Finalize never checks GitHub**; it trusts the agent's terminal write.
  - The orchestrator polls DynamoDB, not `invoke_agent_runtime`.
  - The stranded-task reconciler only fails tasks, never resumes them.
  - AgentCore idle timeout is 8h, not the documented 15 min.
  - There's no 2-minute hydration timer and no DLQ.
- **Gaps the docs don't mention:**
  - The budget can be overspent: spend is rolled up only at terminal status (`budget-rollup.ts:65-73`) and checked only at submit.
  - With no budget set, a task has **no dollar cap** (`orchestrator.ts:669`).
  - The DNS firewall `observationMode: true` is hard-coded (`stacks/agent.ts:572`, `network.ts:63`), and the security group allows 443 to anywhere.
  - ECS has no heartbeat check (`orchestrator.ts:102-137`).
  - Guardrail and onboarding are skipped if their env vars are unset.
  - A failed orchestrator invoke is swallowed.
- **Relevant to E1:** ABCA **already has multi-task orchestration**:
  - `cdk/src/handlers/orchestration-reconciler.ts`
  - `reconcile-stranded-orchestrations.ts`
  - an Orchestration table (`cdk/src/constructs/orchestration-table.ts`)
  - Linear/Jira sub-issue dependencies
  - stacked children with `orchestration_base_branch` / `merge_branches` (`orchestrator.ts:849-853`)
  - post-hook PR base retargeting (`agent/src/post_hooks.py:609-625`)

  **Start E1 by reading these.**

### Agentic Platform (paths under `src/agentic_platform/`)
- **Layers:**
  - `agent/agentic_chat/server.py` (thin server)
  - `controller/agentic_chat_controller.py` (one **module-level shared agent**, `:13`)
  - `agent/agentic_chat_agent.py` (Strands + LiteLLM, calculator tool)
- **Identity:** `AuthMiddleware` checks the JWT against Cognito, then the identity is never used afterwards.
- **No agent calls `MemoryGatewayClient`.** Repo-wide grep. Helm sets `MEMORY_GATEWAY_ENDPOINT`, but nothing reads it.
  Older `diy_agent` and `pydanticai_agent` called it; they were deleted in `75ba436` and `ad3a286`.
- **The shared Strands agent means all users on a pod share one history** (cross-user leak). It's lost on restart,
  and simultaneous requests on a pod get `ConcurrencyException`.
- **Sent to the model:** the shared history plus the new message, the calculator tool, **no system prompt**
  (`SYSTEM_PROMPT` is never used), no user or session ID, and a static `LITELLM_KEY`.
- **IAM:** the EKS agent role can only read one secret (`infrastructure/modules/irsa/agent.tf:36-47`).
  **That secret is the LiteLLM master key** (`modules/litellm/agent-secret.tf:19` = `litellm-secret.tf:30`).
  The user's identity is not forwarded to the LLM gateway. No LiteLLM budgets are configured.
  The AgentCore runtime role has direct Bedrock invoke access (`modules/agentcore/main.tf:164-185`).

### U3 (sharing)
- **Share:** identity, the LLM gateway (per-workload keys), one budget ledger, guardrails, tracing, the memory *service*, read-only tools.
- **Keep separate:** sandboxes and their network, the orchestrator, GitHub credentials and Cedar, memory namespaces and write paths.
- **ABCA today:** Claude Code with `CLAUDE_CODE_USE_BEDROCK=1` (`agent/src/runner.py:176-189`),
  per-task STS-tagged SessionRole (`bedrock_creds_helper.py`).
- **Top risks:**
  1. The trust boundary collapses: untrusted repos plus a shared master key or shared memory.
  2. A noisy neighbour and a single point of failure on the gateway.

## Next steps
1. User: write "What I verified myself" in `update1.md`, `/export` the chat, send Update 1.
2. Update 2: E1 first (build on ABCA's existing orchestration code above), then the two picks.
3. Update 3: J1 (connect it to E1 and to the "COMPLETED isn't really verified" finding), then J2 or J3, then the reflection.
