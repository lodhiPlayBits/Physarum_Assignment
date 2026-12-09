/**
 * J1 test 3, against DynamoDB Local: the failure cascade, the submit-time race, and a late event.
 */
import { GetCommand, PutCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { applyDependencyOutcome, buildCreateTransaction, Tables, TaskView } from '../e1/task-dependencies';
import { createTable, describeEmulator, dropTables, makeClient } from '../test-support/dynamo';

async function get(ddb: DynamoDBDocumentClient, t: Tables, id: string): Promise<TaskView & Record<string, unknown>> {
  return (await ddb.send(new GetCommand({ TableName: t.tasks, Key: { task_id: id } }))).Item as TaskView & Record<string, unknown>;
}

describeEmulator('J1-3: failure chain and submit race (DynamoDB Local)', () => {
  const ddb = makeClient();
  let t: Tables;
  const noStart = async () => { throw new Error('nothing may start'); };

  beforeEach(async () => {
    t = { tasks: await createTable(ddb, 'tasks', 'task_id'), dependencies: await createTable(ddb, 'deps', 'pk', 'sk') };
  });
  afterEach(async () => dropTables(ddb, [t.tasks, t.dependencies]));

  async function create(id: string, deps: string[]): Promise<void> {
    await ddb.send(buildCreateTransaction(t, { task_id: id, user_id: 'u1', repo: 'org/app' }, deps, { pending: deps, depth: 1 }));
  }

  test('A -> B -> C, A FAILED: B and C end FAILED/DEPENDENCY_FAILED; a late COMPLETED for A changes nothing', async () => {
    await ddb.send(new PutCommand({ TableName: t.tasks, Item: { task_id: 'A', status: 'RUNNING', user_id: 'u1', repo: 'org/app' } }));
    await create('B', ['A']);
    await create('C', ['B']);
    expect((await get(ddb, t, 'B')).status).toBe('BLOCKED');

    const a: TaskView = { task_id: 'A', status: 'FAILED', user_id: 'u1', repo: 'org/app' };
    expect((await applyDependencyOutcome(ddb, t, a, noStart)).failed).toEqual(['B']);
    // The stream delivers B's own terminal record next:
    expect((await applyDependencyOutcome(ddb, t, await get(ddb, t, 'B'), noStart)).failed).toEqual(['C']);
    expect(await get(ddb, t, 'C')).toMatchObject({ status: 'FAILED', blocked_reason: 'DEPENDENCY_FAILED' });

    const late: TaskView = { ...a, status: 'COMPLETED', build_passed: true, head_sha: 's', verified_pr_head_sha: 's' };
    expect((await applyDependencyOutcome(ddb, t, late, noStart)).noop).toEqual(['B']);
    expect((await get(ddb, t, 'B')).status).toBe('FAILED');
  });

  test('A finishes between validation and the create transaction: the create is refused, B is never stuck', async () => {
    await ddb.send(new PutCommand({ TableName: t.tasks, Item: { task_id: 'A', status: 'COMPLETED', user_id: 'u1', repo: 'org/app' } }));
    // B was validated while A was RUNNING, so the transaction still lists A as pending:
    await expect(create('B', ['A'])).rejects.toBeInstanceOf(TransactionCanceledException);
    expect(await get(ddb, t, 'B')).toBeUndefined(); // the caller re-validates and creates B SUBMITTED, or returns 409
  });
});
