/**
 * P1: tenant and user budgets that cannot overshoot: reserve before the task runs, settle when it ends.
 *
 * Replaces ABCA's check-at-submit plus add-at-terminal (abca/cdk/src/handlers/shared/budgets.ts:404-477,
 * cdk/src/handlers/budget-rollup.ts:144-166), which lets concurrent tasks overspend.
 * Plugs in at create-task-core.ts:462-517 (reserve) and budget-rollup.ts (settle).
 *
 * One item per ledger per month holds `available` directly, because a DynamoDB condition cannot add
 * attributes together (no `limit - committed - reserved >= :r`). Money is integer cents: no floats.
 * The hold is the task's max_budget_usd, made required; the agent stops at that cap (runner.py:600-603),
 * so actual spend exceeds the hold by at most one turn.
 */
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

/** e.g. { pk: 'TENANT#t-a#2026-12' } and { pk: 'USER#u-1#2026-12' } */
export interface LedgerKey { readonly pk: string }

export async function openLedger(ddb: DynamoDBDocumentClient, table: string, key: LedgerKey, limitCents: number): Promise<void> {
  await ddb.send(new PutCommand({
    TableName: table,
    Item: { ...key, limit_cents: limitCents, available: limitCents, reserved: 0, committed: 0 },
    ConditionExpression: 'attribute_not_exists(pk)',
  }));
}

/**
 * Reserve `holdCents` for `taskId` on every ledger at once (tenant and user), or on none.
 * Fails if any ledger lacks the money, or if this task already holds a reservation there (idempotent retry).
 */
export async function reserve(ddb: DynamoDBDocumentClient, table: string, keys: readonly LedgerKey[],
  taskId: string, holdCents: number): Promise<boolean> {
  assertCents(holdCents);
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: keys.map((key) => ({
        Update: {
          TableName: table,
          Key: key,
          UpdateExpression: 'SET available = available - :r, reserved = reserved + :r ADD holds :tset',
          ConditionExpression: 'available >= :r AND (attribute_not_exists(holds) OR NOT contains(holds, :t))',
          ExpressionAttributeValues: { ':r': holdCents, ':t': taskId, ':tset': new Set([taskId]) },
        },
      })),
    }));
    return true;
  } catch (err) {
    if ((err as Error).name === 'TransactionCanceledException') return false;
    throw err;
  }
}

/**
 * Settle the task: release its hold and charge what it actually spent. Idempotent: the hold is
 * removed in the same write, so a second settle (a retried stream record) fails its condition.
 * `actualCents` may exceed the hold by one turn; `available` may then go slightly negative, which
 * blocks the next reservation, the intended outcome.
 */
export async function settle(ddb: DynamoDBDocumentClient, table: string, keys: readonly LedgerKey[],
  taskId: string, holdCents: number, actualCents: number): Promise<boolean> {
  assertCents(holdCents);
  assertCents(actualCents);
  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: keys.map((key) => ({
        Update: {
          TableName: table,
          Key: key,
          // DynamoDB allows one operator per SET operand, so pass the net change to `available`.
          UpdateExpression: 'SET available = available + :delta, reserved = reserved - :r, committed = committed + :actual DELETE holds :tset',
          ConditionExpression: 'contains(holds, :t)',
          ExpressionAttributeValues: {
            ':delta': holdCents - actualCents, ':r': holdCents, ':actual': actualCents, ':t': taskId, ':tset': new Set([taskId]),
          },
        },
      })),
    }));
    return true;
  } catch (err) {
    if ((err as Error).name === 'TransactionCanceledException') return false;
    throw err;
  }
}

function assertCents(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`amount must be a non-negative integer of cents, got ${n}`);
}
