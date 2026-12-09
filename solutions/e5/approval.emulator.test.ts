/** E5 against DynamoDB Local: hash-bound decisions, no reuse for a different action, single use under concurrency. */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { actionHash, CanonicalAction, consume, decide, requestApproval } from './approval';
import { createTable, describeEmulator, dropTables, makeClient } from '../test-support/dynamo';

const refund = (amountMinor: string): CanonicalAction => ({
  tenant_id: 't-a', subject: 'conv-42', tool: 'issue_refund', target: 'order/ORD-1001', policy_version: '2026-12-01',
  args: { order_id: 'ORD-1001', amount_minor: amountMinor, currency: 'EUR' },
});
const NOW = 1_800_000_000;

describeEmulator('E5: approval consumption (DynamoDB Local)', () => {
  const ddb = makeClient();
  let table: string;
  const status = async (id: string) => (await ddb.send(new GetCommand({ TableName: table, Key: { approval_id: id } }))).Item?.status;

  beforeEach(async () => {
    table = await createTable(ddb, 'approvals', 'approval_id');
    await requestApproval(ddb, table, 'ap-1', refund('5000'), 'agent:u-1', NOW + 1800);
  });
  afterEach(async () => dropTables(ddb, [table]));

  test('approve EUR 50, then try EUR 500 with the same approval: refused, and the EUR 50 approval still works once', async () => {
    expect(await decide(ddb, table, 'ap-1', actionHash(refund('5000')), 'approver:u-9', true, NOW)).toBe(true);
    expect(await consume(ddb, table, 'ap-1', refund('50000'), NOW + 1)).toBe(false);
    expect(await consume(ddb, table, 'ap-1', refund('5000'), NOW + 2)).toBe(true);
    expect(await status('ap-1')).toBe('CONSUMED');
  });

  test('10 concurrent consumes of one approval: exactly one wins', async () => {
    await decide(ddb, table, 'ap-1', actionHash(refund('5000')), 'approver:u-9', true, NOW);
    const wins = await Promise.all(Array.from({ length: 10 }, () => consume(ddb, table, 'ap-1', refund('5000'), NOW + 1)));
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  test('the approver must have been shown this exact action', async () => {
    expect(await decide(ddb, table, 'ap-1', actionHash(refund('50000')), 'approver:u-9', true, NOW)).toBe(false);
    expect(await status('ap-1')).toBe('PENDING');
  });

  test('self-approval is refused', async () => {
    expect(await decide(ddb, table, 'ap-1', actionHash(refund('5000')), 'agent:u-1', true, NOW)).toBe(false);
  });

  test('no consumption before approval, after denial, or after expiry', async () => {
    expect(await consume(ddb, table, 'ap-1', refund('5000'), NOW)).toBe(false); // still PENDING
    await requestApproval(ddb, table, 'ap-2', refund('5000'), 'agent:u-1', NOW + 10);
    await decide(ddb, table, 'ap-2', actionHash(refund('5000')), 'approver:u-9', true, NOW);
    expect(await consume(ddb, table, 'ap-2', refund('5000'), NOW + 11)).toBe(false); // expired
    await decide(ddb, table, 'ap-1', actionHash(refund('5000')), 'approver:u-9', false, NOW);
    expect(await consume(ddb, table, 'ap-1', refund('5000'), NOW + 1)).toBe(false); // denied
  });

  test('a late decision after expiry is refused', async () => {
    expect(await decide(ddb, table, 'ap-1', actionHash(refund('5000')), 'approver:u-9', true, NOW + 1800)).toBe(false);
  });
});
