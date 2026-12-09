# Take-home context, part 2 (handoff for a new session)

Read `CONTEXT.md` first: assignment, setup, working rules, Update 1 findings. This file covers the
second session (9 Dec 2026): Update 2 design work. Last updated: 9 Dec 2026.

## Status

| Update | Status |
|---|---|
| 1 Understand | Answers in `update1.md`. The user still writes "What I verified myself" and sends it |
| 2 Extend | **Written:** `update2.md` (E1, E5, P1). The "What I verified myself" heading is empty, for the user |
| 3 Judge AI work | **Not started.** J1 is required; then J2 or J3; then a reflection of at most 5 lines |

**Picks made:** E5 from E2–E6; P1 from P1/P2/D1/D2. Still open for Update 3: J2 (security flaws in a URL-building tool) vs J3 ("40 tests pass" but all mocked).

**Deadline:** today, Wed 9 Dec 2026, 6:00 PM IST.

**Files in `/home/ubuntu/takehome/new/`:**
- `update1.md`
- `update2.md`
- `CONTEXT.md`, `CONTEXT2.md`
- `2026-12-09-031553-contextmd-take-this-context-file-and-understand.txt`: export of this session's chat
- `2026-12-08-181432-pastedcontent-id50ea.txt`: earlier paste, not read

## Rules (unchanged)
- Prove every claim from the code with file:line; don't trust the docs.
- Short and specific.
- The user writes "What I verified myself". Never write it for them.
- Plain-language explanations on request.

The repo's `AGENTS.md` asks contributors to ask before adding new constructs, so the designs mention it.

## New code findings from this session

### ABCA (`abca/`, commit 681770d5)
- **Linear and Jira orchestration:**
  - Graph and rows: `cdk/src/handlers/shared/orchestration-store.ts:54-142`; seed at `:474`; ID derived from the parent at `:319`.
  - Cycle check: `cdk/src/handlers/shared/orchestration-dag.ts:82`.
  - Plan: `cdk/src/handlers/shared/orchestration-reconcile.ts:84-86` (success = `COMPLETED && build_passed !== false`), `:104-183`.
  - Release claim: `cdk/src/handlers/shared/orchestration-release.ts:445-460`, `:606-625`.
  - Base branch: `cdk/src/handlers/shared/orchestration-base-branch.ts:73-93`.
  - Stream trigger: `cdk/src/constructs/orchestration-reconciler.ts:152-161`.
  - 10-min sweep with a full table scan: `cdk/src/handlers/reconcile-stranded-orchestrations.ts:124-142`.
  - `declarativeGraphSource` is defined but has no caller: `cdk/src/handlers/shared/orchestration-graph-source.ts:121`.
- **Stale comment:** `constructs/orchestration-table.ts` says the table is "not instantiated", but it is (`stacks/agent.ts:345`).
- **GitHub webhook** drops every event except `deployment_status` and `check_run`, which is used only for Amplify previews (`cdk/src/handlers/github-webhook.ts:94`, `:112`). So ABCA can't see CI status, pushes, or PR updates. Restacks fire only after ABCA's own iteration tasks (`cdk/src/handlers/orchestration-reconciler.ts:1181-1192`). Restacking is a merge, not a rebase (`agent/src/repo.py:1105`).
- **Status machine:**
  - `TaskStatus`, `PRE_ACTIVE_STATUSES`, `VALID_TRANSITIONS`: `cdk/src/constructs/task-status.ts:48-169`.
  - `transitionTask` writes with the condition `#status = :fromStatus`: `cdk/src/handlers/shared/orchestrator.ts:221-276`.
  - Cancel's condition is `NOT status IN terminal`: `cdk/src/handlers/shared/cancel-task-core.ts:105`.
- **TaskTable:** its stream has 1 of 2 consumer slots used (`cdk/src/constructs/task-table.ts:131-142`). `StatusIndex` exists (`:156-158`).
- **Soft-deny approval flow:**
  - Cedar rules: `agent/policies/soft_deny.cedar`.
  - Hook: `agent/src/hooks.py:551`, `:708-1103`; poll at `:1177`.
  - Transactions: `agent/src/task_state.py:648`, `:729`.
  - Approve: `cdk/src/handlers/approve-task.ts:169-212`.
  - Gaps: users approve their own requests (`:177`); 256-character preview (`hooks.py:70`); the stored hash is never checked; no workflow-file rule; Bash bypasses `write_file` rules; Cedar sees no tool arguments (`agent/src/policy.py:1116-1119`).
- **Budgets and teams:**
  - Teams are Cognito groups (`gateway.ts:63-69`, `budgets.ts:203-235`).
  - Checked only at submit (`budgets.ts:404-477`).
  - A user in several groups is charged in full to each (`budget-rollup.ts:131`, `:166`).
  - **Repos have no owning team** (`repo-config.ts:157-211`), so anyone can run against any onboarded repo and get its memory and GitHub token (`orchestrator.ts:585`).
- **Capacity numbers:** 10 concurrent tasks per user (`stacks/agent.ts:666`); 1 NAT gateway (`agent-vpc.ts:162`); polling every 30s × 1020 (`orchestrate-task.ts:78`); 500 turns max, default 100 (`validation.ts:34`).

### Agentic platform (`agentic-platform/`, commit d94cc2f)
- **No tenant concept anywhere.** Memory gateway scoping per user is done well: controllers overwrite `user_id` (`service/memory_gateway/api/*_controller.py:11-14`). No row-level security.
- **LiteLLM:** the agent key is the master key (`infrastructure/modules/litellm/agent-secret.tf:15-20`). No virtual keys. A global `LITELLM_MAX_BUDGET=100`/1h is set only in ECS (`infrastructure/modules/ecs/ecs-service.tf:112-118`); not confirmed that LiteLLM reads it.
- **Sizing:** `agentic-chat` 1 replica at 100m CPU (`k8s/helm/values/applications/agentic-chat-values.yaml:9`, `:31`); LiteLLM 1 replica at 100m (`k8s/helm/charts/litellm/values.yaml:9`); Redis `cache.t4g.micro`; Aurora `db.t4g.medium`.
- **Strands 1.23.0** (source in an old scratchpad: `/tmp/claude-1001/-home-ubuntu-takehome-new/cc323e8e-45f5-431d-a1bb-1f724864217b/scratchpad/strands-1.23.0`):
  - interrupts from `BeforeToolCallEvent`: `hooks/events.py:111`
  - IDs from `toolUseId`: `:147`
  - saved by the session manager: `types/session.py:136`, `:176`
  - **any prompt while an interrupt is pending raises `TypeError`**: `interrupt.py:82-89`
  - hooks can modify `tool_use`: `events.py:135`

## Design decisions in update2.md (to defend on the call)
- **E1:**
  - New `BLOCKED` status: pre-active, no slot.
  - Dependencies immutable and only on existing tasks, so cycles are impossible.
  - Reverse edges in a new table; gate fields on B's row.
  - Release: `DELETE pending_deps` (idempotent), then a conditional `BLOCKED → SUBMITTED`.
  - The create transaction includes a `ConditionCheck` on A, which closes the race at submit.
  - "Done" = `COMPLETED`, no failed build, and the PR exists at the recorded commit.
  - B stacks on A's commit and catches up by merging, not rebasing.
  - A squash merge of A means the platform rebases B with `--onto`.
- **E5:**
  - One approval contract. Hold (ABCA) vs park (chat, Strands interrupt plus S3 session).
  - `action_hash` = SHA-256 of the canonical action; a commit ID binds code changes.
  - Single-use consume `APPROVED → CONSUMED`, conditioned on the hash.
  - A signed token checked at the refund API.
  - `this_call` scope only for high severity.
  - Expiry auto-resumes chat with a deny.
- **P1:**
  - `custom:tenant_id` claim; each gateway derives the tenant from the verified credential.
  - Task token plus STS tag for sandboxes; IAM `PrincipalTag` conditions.
  - Auth proxy in front of LiteLLM with per-tenant virtual keys.
  - Postgres RLS; ABCA repo ownership.
  - Budgets: reserve, then settle, on an `available` attribute (DynamoDB conditions can't add up attributes); a required task cap bounds overshoot to one turn.
  - 10x: chat pods break first; then Bedrock throughput; storage is fine; **human PR review is the real bottleneck**.

## Next steps
1. User: write "What I verified myself" in `update1.md` and `update2.md`, export the chats, send Update 1, then Update 2.
2. Update 3, J1: critique "add `depends_on`, scan all tasks every minute, start any whose dependencies are `COMPLETED`". Points:
   - The full scan scales with the whole table; use the stream and a `StatusIndex` query instead.
   - Two scanners can both start B; fix with the conditional claim.
   - `COMPLETED` is the agent's own claim (finalize never checks GitHub, `orchestrator.ts:1163-1226`) and ignores `build_passed`.
   - Failure, cancel and cycles aren't handled.
   - Keep: the `depends_on` idea. Change: the trigger, the claim, and the meaning of "done".
   - Reuse E1 for the three tests.
3. Update 3, choose J2 or J3:
   - J3 connects to the earlier finding that conditional-write tests need the emulator tier (`cdk/test/emulator/`).
   - J2 needs the URL-building tool from the prompt.
4. Reflection: at most 5 lines.
