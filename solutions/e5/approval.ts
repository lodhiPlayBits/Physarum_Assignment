/**
 * E5: single-use approval bound to the exact action.
 *
 * Fixes three gaps in ABCA's soft-deny flow:
 *  - tool_input_sha256 is stored (agent/src/hooks.py:811) but never checked; here the hash is checked when
 *    the approver decides AND when the tool runs.
 *  - an approval can be reused; here APPROVED -> CONSUMED happens once, in a conditional write, before the tool runs.
 *  - users approve their own requests (cdk/src/handlers/approve-task.ts:177); here the approver must differ.
 * decide() plugs into approve-task.ts:169-212; consume() is called by the PreToolUse hook (hooks.py:985-1004)
 * through the agent's task_state.py, next to :729. Python hashing lives in canonical_action.py; both
 * languages are tested against contracts/approval-hash-vectors.json.
 */
import { createHash } from 'node:crypto';
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/**
 * Canonical JSON (the RFC 8785 JCS rules for the subset we allow): keys sorted by UTF-16 code units,
 * no whitespace, integers only. Money is an integer-string ("5000"), never a float, so the two languages
 * cannot disagree about number formatting.
 */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`only safe integers are allowed in an action, got ${value}`);
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort(); // default sort compares UTF-16 code units, as JCS requires
    return `{${keys.map((k) => {
      const v = value[k];
      if (v === undefined) throw new Error(`undefined value for key ${k}`);
      return `${JSON.stringify(k)}:${canonicalJson(v)}`;
    }).join(',')}}`;
  }
  throw new Error(`unsupported type ${typeof value}`);
}

/** The canonical action: who, which tool, which target, under which policy, with the exact arguments. */
export interface CanonicalAction {
  tenant_id: string;
  subject: string;
  tool: string;
  target: string;
  policy_version: string;
  args: { [k: string]: Json };
}

export function actionHash(action: CanonicalAction): string {
  return createHash('sha256').update(canonicalJson(action as unknown as Json), 'utf8').digest('hex');
}

export async function requestApproval(ddb: DynamoDBDocumentClient, table: string, approvalId: string,
  action: CanonicalAction, requestedBy: string, expiresAtEpoch: number): Promise<void> {
  await ddb.send(new PutCommand({
    TableName: table,
    Item: { approval_id: approvalId, status: 'PENDING', action_hash: actionHash(action), requested_by: requestedBy, expires_at: expiresAtEpoch },
    ConditionExpression: 'attribute_not_exists(approval_id)',
  }));
}

/** The approver echoes the hash of the action they were shown. A different action, a self-approval, or a late decision fails. */
export async function decide(ddb: DynamoDBDocumentClient, table: string, approvalId: string, shownHash: string,
  approver: string, approve: boolean, nowEpoch: number): Promise<boolean> {
  return conditional(ddb, new UpdateCommand({
    TableName: table,
    Key: { approval_id: approvalId },
    UpdateExpression: 'SET #status = :to, decided_by = :who, decided_at = :now',
    ConditionExpression: '#status = :pending AND action_hash = :h AND requested_by <> :who AND expires_at > :now',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':to': approve ? 'APPROVED' : 'DENIED', ':who': approver, ':now': nowEpoch, ':pending': 'PENDING', ':h': shownHash },
  }));
}

/**
 * Called immediately before the tool runs, with the action as the tool will receive it (after every
 * hook has run). Recomputes the hash and consumes the approval once. Run the tool only on `true`.
 */
export async function consume(ddb: DynamoDBDocumentClient, table: string, approvalId: string,
  action: CanonicalAction, nowEpoch: number): Promise<boolean> {
  return conditional(ddb, new UpdateCommand({
    TableName: table,
    Key: { approval_id: approvalId },
    UpdateExpression: 'SET #status = :consumed, consumed_at = :now',
    ConditionExpression: '#status = :approved AND action_hash = :h AND expires_at > :now',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':consumed': 'CONSUMED', ':approved': 'APPROVED', ':h': actionHash(action), ':now': nowEpoch },
  }));
}

async function conditional(ddb: DynamoDBDocumentClient, cmd: UpdateCommand): Promise<boolean> {
  try {
    await ddb.send(cmd);
    return true;
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}
