/**
 * P1 budget tests against DynamoDB Local. "No overshoot under concurrency" is a property of the engine's
 * conditional writes, so it is not tested with mocks.
 */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { openLedger, reserve, settle } from './budget-ledger';
import { createTable, describeEmulator, dropTables, makeClient } from '../test-support/dynamo';

describeEmulator('P1: reserve and settle (DynamoDB Local)', () => {
  const ddb = makeClient();
  let table: string;
  const tenant = { pk: 'TENANT#t-a#2026-12' };
  const user = { pk: 'USER#u-1#2026-12' };
  const read = async (pk: string) => (await ddb.send(new GetCommand({ TableName: table, Key: { pk } }))).Item!;

  beforeEach(async () => { table = await createTable(ddb, 'ledger', 'pk'); });
  afterEach(async () => dropTables(ddb, [table]));

  test('20 concurrent $5 reservations against $20: exactly 4 succeed, nothing overshoots', async () => {
    await openLedger(ddb, table, tenant, 2000);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => reserve(ddb, table, [tenant], `task-${i}`, 500)),
    );
    expect(results.filter(Boolean)).toHaveLength(4);
    expect(await read(tenant.pk)).toMatchObject({ available: 0, reserved: 2000, committed: 0 });
  });

  test('tenant and user are reserved together or not at all', async () => {
    await openLedger(ddb, table, tenant, 10_000);
    await openLedger(ddb, table, user, 300); // the user's own cap is the tighter one
    expect(await reserve(ddb, table, [tenant, user], 'task-1', 500)).toBe(false);
    expect(await read(tenant.pk)).toMatchObject({ available: 10_000, reserved: 0 }); // tenant untouched
  });

  test('a retried reservation for the same task does not hold twice', async () => {
    await openLedger(ddb, table, tenant, 2000);
    expect(await reserve(ddb, table, [tenant], 'task-1', 500)).toBe(true);
    expect(await reserve(ddb, table, [tenant], 'task-1', 500)).toBe(false);
    expect(await read(tenant.pk)).toMatchObject({ available: 1500, reserved: 500 });
  });

  test('settle charges actual spend, releases the rest, and is idempotent', async () => {
    await openLedger(ddb, table, tenant, 2000);
    await reserve(ddb, table, [tenant], 'task-1', 500);
    expect(await settle(ddb, table, [tenant], 'task-1', 500, 320)).toBe(true);
    expect(await settle(ddb, table, [tenant], 'task-1', 500, 320)).toBe(false); // retried stream record
    const item = await read(tenant.pk);
    expect(item).toMatchObject({ available: 1680, reserved: 0, committed: 320 });
    expect(item.available).toBe(item.limit_cents - item.committed);
  });

  test('settling a task that never reserved does nothing', async () => {
    await openLedger(ddb, table, tenant, 2000);
    expect(await settle(ddb, table, [tenant], 'ghost', 500, 100)).toBe(false);
    expect(await read(tenant.pk)).toMatchObject({ available: 2000, committed: 0 });
  });

  test('fractional or negative amounts are refused before any write', async () => {
    await expect(reserve(ddb, table, [tenant], 't', 4.99)).rejects.toThrow('integer of cents');
    await expect(settle(ddb, table, [tenant], 't', 500, -1)).rejects.toThrow('integer of cents');
  });
});
