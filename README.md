# Physarum take-home: Gaurav Lodhi

Answers, code and unedited AI chats for the final-round take-home on the two AWS sample repos:

- **ABCA** (background coding agent): `main` at `681770d5`
- **Agentic Platform**: pinned at `d94cc2f`

Every claim about either repo cites `file:line` at those commits. The repos themselves are not included here.

## What's where

| Folder | Contents |
|---|---|
| [`answers/`](answers/) | One file per update, as Markdown and PDF. Each ends with **What I verified myself** |
| [`solutions/`](solutions/) | Code and tests for E1, J1, J2, P1, E5 and E6. Its [README](solutions/README.md) maps each file to its answer |
| [`chats/`](chats/) | The AI chats, unedited, plus the handoff notes between sessions |

## Questions answered

| Update | Items | Answer | Code |
|---|---|---|---|
| 1 Understand | U1 trace a coding task, U2 trace a chat message, U3 what to share between the systems | [`answers/update1.md`](answers/update1.md) | — |
| 2 Extend | **E1** task dependencies (required), **E5** human approval, **P1** tenant isolation and budgets, plus **E6** read-only MCP tool as an extra | [`answers/update2.md`](answers/update2.md) | `solutions/e1`, `e5`, `p1`, `e6` |
| 3 Judge AI work | **J1** critique of "scan every minute" (required), **J2** security review and secure rewrite, reflection | [`answers/update3.md`](answers/update3.md) | `solutions/j1`, `j2` |

## Run the tests

You only need Docker. Node, Python, DynamoDB Local and Postgres all run in containers:

```bash
bash solutions/scripts/run-all.sh
```

Last run: **88 tests passed, plus 5 of 5 Postgres row-level-security checks.**
- 72 of the tests need no AWS.
- The other 16 run against DynamoDB Local, because exactly-once release, no budget overshoot and single-use approval depend on real conditional writes. Without DynamoDB Local these 16 are reported as skipped, not faked.
- The key tests were also checked by removing the guard they protect and confirming they fail. Details are in [`solutions/README.md`](solutions/README.md).

## Main findings

These are found in the code, not the docs:

1. **ABCA's docs describe limits that don't exist.** There is no system-wide concurrency cap and no 10-tasks-per-hour rate limit. Admission is per user only.
2. **"COMPLETED" is the agent's own claim.** Finalize accepts the agent's terminal write without checking GitHub, and the dependency release counts an absent build result as a pass. E1 and J1 tighten this.
3. **The chat agent is one module-level Strands agent shared by every user on a pod,** so conversation history leaks across users. It also sends the LiteLLM **master key**, never the user's identity.
4. **ABCA exports the GitHub push token into the environment of the process that runs repo code and the agent's Bash tool,** while DNS filtering is in observation mode only.
5. **Budgets can be overspent.** They're checked only at submit and charged only at the end. P1's reserve-then-settle ledger fixes this. It's tested under concurrency.

## How I used AI

The work was done with Claude Code across three sessions. The exports in `chats/` are unedited:

| File | Session |
|---|---|
| `2026-12-08-181432-pastedcontent-id50ea.txt` | 1: the assignment, setup, and Update 1 |
| `2026-12-09-031553-contextmd-take-this-context-file-and-understand.txt` | 2: Update 2 design (E1, E5, P1) |
| `2026-12-09-035422-context2md-take-this-context-file-and-read-it.txt` | 3: Update 3 (J1, J2), the code in `solutions/`, and E6. This export was taken partway through the session, so it ends before the code work |
| `CONTEXT.md`, `CONTEXT2.md` | Handoff notes the AI wrote at the end of sessions 1 and 2, so the next session didn't have to re-read the code |

My own checks are in the **What I verified myself** section of each answer file.
