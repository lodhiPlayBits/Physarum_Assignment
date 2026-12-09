/**
 * E1: task B depends on task A and starts from A's branch.
 *
 * Plugs in as abca/cdk/src/handlers/shared/task-dependencies.ts (new):
 *  - validateDependencies: called by create-task-core.ts after idempotency (:400-456), before the budget check (:462).
 *  - buildCreateTransaction: replaces the single Put at create-task-core.ts:828.
 *  - applyDependencyOutcome: called for each terminal TaskTable record by the existing stream consumer
 *    (orchestration-reconciler.ts:1813), and by the 10-minute BLOCKED sweep.
 * The DynamoDB client is passed in, not module-level as in ABCA, so tests can point it at DynamoDB Local.
 */
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { assertValidTransition, TaskStatus, TaskStatusType, TERMINAL_STATUSES } from './task-status';

export const MAX_DEPENDENCIES = 5;
export const MAX_DEPTH = 10;

export interface Tables { readonly tasks: string; readonly dependencies: string }

/** The fields of a task this module reads. */
export interface TaskView {
  readonly task_id: string;
  readonly status: TaskStatusType;
  readonly user_id: string;
  readonly repo: string;
  readonly dependency_depth?: number;
  readonly build_passed?: boolean;
  readonly branch_name?: string;
  readonly head_sha?: string;
  /** Head commit of A's PR as the platform read it from GitHub, not as the agent reported it. */
  readonly verified_pr_head_sha?: string;
}

export type DependencyError =
  | { code: 400; reason: 'INVALID_DEPENDENCIES' | 'TOO_DEEP' }
  | { code: 404; reason: 'DEPENDENCY_NOT_FOUND'; task_id: string }
  | { code: 403; reason: 'DEPENDENCY_FORBIDDEN'; task_id: string }
  | { code: 422; reason: 'DEPENDENCY_OTHER_REPO'; task_id: string }
  | { code: 409; reason: 'DEPENDENCY_FAILED'; task_id: string };

export type Validation =
  | { ok: true; pending: string[]; depth: number }
  | { ok: false; error: DependencyError };

/**
 * "A is done" for releasing B. Stricter than ABCA's `build_passed !== false`
 * (orchestration-reconcile.ts:85): an absent build result does not count, and the PR must exist on
 * GitHub at the commit A recorded, because finalize trusts the agent's own terminal write (orchestrator.ts:1163).
 */
export function isSatisfied(t: TaskView): boolean {
  return t.status === TaskStatus.COMPLETED
    && t.build_passed === true
    && !!t.head_sha
    && t.verified_pr_head_sha === t.head_sha;
}

export type Plan =
  | { kind: 'release' }
  | { kind: 'fail'; reason: 'DEPENDENCY_FAILED' }
  | { kind: 'cancel'; reason: 'DEPENDENCY_CANCELLED' }
  | { kind: 'ignore' };

/** Pure: what A's record means for every task waiting on A. */
export function planDependencyOutcome(a: TaskView): Plan {
  if (!TERMINAL_STATUSES.includes(a.status)) return { kind: 'ignore' };
  if (isSatisfied(a)) return { kind: 'release' };
  if (a.status === TaskStatus.CANCELLED) return { kind: 'cancel', reason: 'DEPENDENCY_CANCELLED' };
  return { kind: 'fail', reason: 'DEPENDENCY_FAILED' }; // FAILED, TIMED_OUT, or COMPLETED but not verified
}

/**
 * Validate B's depends_on. Dependencies may only name tasks that already exist and can never be edited,
 * so a cycle cannot form through this path. `load` is a BatchGet on TaskTable in production.
 */
export async function validateDependencies(
  caller: { user_id: string },
  repo: string,
  dependsOn: readonly string[],
  load: (ids: readonly string[]) => Promise<ReadonlyMap<string, TaskView>>,
): Promise<Validation> {
  const ids = [...dependsOn];
  if (ids.length === 0 || ids.length > MAX_DEPENDENCIES || new Set(ids).size !== ids.length
    || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    return { ok: false, error: { code: 400, reason: 'INVALID_DEPENDENCIES' } };
  }
  const found = await load(ids);
  const pending: string[] = [];
  let depth = 0;
  for (const id of ids) {
    const dep = found.get(id);
    if (!dep) return { ok: false, error: { code: 404, reason: 'DEPENDENCY_NOT_FOUND', task_id: id } };
    if (dep.user_id !== caller.user_id) return { ok: false, error: { code: 403, reason: 'DEPENDENCY_FORBIDDEN', task_id: id } };
    if (dep.repo !== repo) return { ok: false, error: { code: 422, reason: 'DEPENDENCY_OTHER_REPO', task_id: id } };
    const plan = planDependencyOutcome(dep);
    if (plan.kind === 'fail' || plan.kind === 'cancel') {
      return { ok: false, error: { code: 409, reason: 'DEPENDENCY_FAILED', task_id: id } };
    }
    if (plan.kind === 'ignore') pending.push(id); // still running
    depth = Math.max(depth, 1 + (dep.dependency_depth ?? 0));
  }
  if (depth > MAX_DEPTH) return { ok: false, error: { code: 400, reason: 'TOO_DEEP' } };
  return { ok: true, pending, depth };
}

/**
 * One transaction: B, an edge per pending dependency, and a ConditionCheck that each pending dependency
 * is still not terminal. If A finishes between validation and this write, the transaction is cancelled
 * and the caller re-validates, so B can never be left BLOCKED on a task whose terminal event already passed.
 */
export function buildCreateTransaction(tables: Tables, task: Record<string, unknown> & { task_id: string },
  dependsOn: readonly string[], v: { pending: string[]; depth: number }): TransactWriteCommand {
  const blocked = v.pending.length > 0;
  return new TransactWriteCommand({
    TransactItems: [
      { Put: {
        TableName: tables.tasks,
        Item: {
          ...task,
          status: blocked ? TaskStatus.BLOCKED : TaskStatus.SUBMITTED,
          depends_on: [...dependsOn],
          dependency_depth: v.depth,
          ...(blocked && { pending_deps: new Set(v.pending) }),
        },
        ConditionExpression: 'attribute_not_exists(task_id)',
      } },
      ...v.pending.flatMap((dep) => [
        { Put: { TableName: tables.dependencies, Item: { pk: `task#${dep}`, sk: `dependent#${task.task_id}` } } },
        { ConditionCheck: {
          TableName: tables.tasks,
          Key: { task_id: dep },
          ConditionExpression: 'NOT (#status IN (:c, :f, :x, :t))',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':c': 'COMPLETED', ':f': 'FAILED', ':x': 'CANCELLED', ':t': 'TIMED_OUT' },
        } },
      ]),
    ],
  });
}

export interface ApplyResult { released: string[]; failed: string[]; cancelled: string[]; noop: string[] }

/**
 * Apply A's terminal record to every task waiting on A. Safe under duplicate and concurrent delivery:
 *  1. DELETE A from B's pending_deps (removing an absent element is a no-op), only while B is BLOCKED.
 *  2. When the set is empty (DynamoDB drops an empty set), claim BLOCKED -> SUBMITTED with a condition.
 *     Exactly one caller wins the claim; only the winner calls startTask (the orchestrator invoke).
 */
export async function applyDependencyOutcome(ddb: DynamoDBDocumentClient, tables: Tables, a: TaskView,
  startTask: (taskId: string) => Promise<void>): Promise<ApplyResult> {
  const result: ApplyResult = { released: [], failed: [], cancelled: [], noop: [] };
  const plan = planDependencyOutcome(a);
  if (plan.kind === 'ignore') return result;
  for (const b of await listDependents(ddb, tables, a.task_id)) {
    try {
      if (plan.kind === 'release') {
        const res = await ddb.send(new UpdateCommand({
          TableName: tables.tasks,
          Key: { task_id: b },
          UpdateExpression: 'DELETE pending_deps :a',
          ConditionExpression: '#status = :blocked',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':a': new Set([a.task_id]), ':blocked': TaskStatus.BLOCKED },
          ReturnValues: 'ALL_NEW',
        }));
        if (res.Attributes?.pending_deps) { result.noop.push(b); continue; } // still waiting on another dependency
        await transition(ddb, tables, b, TaskStatus.SUBMITTED, 'attribute_not_exists(pending_deps)', {
          ...(a.branch_name && a.head_sha && { dependency_base: { task_id: a.task_id, branch: a.branch_name, sha: a.head_sha } }),
        });
        await startTask(b);
        result.released.push(b);
      } else {
        const to = plan.kind === 'fail' ? TaskStatus.FAILED : TaskStatus.CANCELLED;
        await transition(ddb, tables, b, to, undefined, { blocked_reason: plan.reason });
        (plan.kind === 'fail' ? result.failed : result.cancelled).push(b);
        // B's own terminal record reaches this function through the same stream and cascades to B's dependents.
      }
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) { result.noop.push(b); continue; } // lost the race, or B moved on
      throw err;
    }
  }
  return result;
}

async function listDependents(ddb: DynamoDBDocumentClient, tables: Tables, taskId: string): Promise<string[]> {
  const out: string[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({
      TableName: tables.dependencies,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `task#${taskId}` },
      ExclusiveStartKey: start,
    }));
    for (const item of res.Items ?? []) out.push(String(item.sk).slice('dependent#'.length));
    start = res.LastEvaluatedKey;
  } while (start);
  return out;
}

/** transitionTask (orchestrator.ts:221-276) with an extra condition; always from BLOCKED here. */
async function transition(ddb: DynamoDBDocumentClient, tables: Tables, taskId: string, to: TaskStatusType,
  extraCondition: string | undefined, attrs: Record<string, unknown>): Promise<void> {
  assertValidTransition(TaskStatus.BLOCKED, to);
  const now = new Date().toISOString();
  const names: Record<string, string> = { '#status': 'status', '#updatedAt': 'updated_at' };
  const values: Record<string, unknown> = { ':from': TaskStatus.BLOCKED, ':to': to, ':now': now };
  let update = 'SET #status = :to, #updatedAt = :now';
  for (const [k, v] of Object.entries(attrs)) {
    names[`#a_${k}`] = k;
    values[`:a_${k}`] = v;
    update += `, #a_${k} = :a_${k}`;
  }
  await ddb.send(new UpdateCommand({
    TableName: tables.tasks,
    Key: { task_id: taskId },
    UpdateExpression: update,
    ConditionExpression: `#status = :from${extraCondition ? ` AND ${extraCondition}` : ''}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
}
