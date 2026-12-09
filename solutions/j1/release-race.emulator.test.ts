/**
 * J1 test 1: two schedulers at once start B exactly once.
 *
 * Needs DynamoDB Local (see test-support/dynamo.ts). It must not be a mocked test: ABCA's own release
 * test builds ConditionalCheckFailedException by hand (cdk/test/handlers/shared/orchestration-release.test.ts:683-684),
 * which proves the losing path handles the error, not that the engine rejects the second claim.
 *
 * The proposed design ("scan every minute, start whatever has COMPLETED dependencies") has no claim step,
 * so two overlapping scans both start B. These tests fail for it and pass for e1/task-dependencies.ts.
 */
import { GetCommand, PutCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { applyDependencyOutcome, Tables, TaskView } from '../e1/task-dependencies';
import { createTable, describeEmulator, dropTables, makeClient } from '../test-support/dynamo';

const done = (id: string): TaskView => ({
  task_id: id, status: 'COMPLETED', user_id: 'u1', repo: 'org/app',
  build_passed: true, head_sha: `sha-${id}`, verified_pr_head_sha: `sha-${id}`, branch_name: `bgagent/${id}`,
});

async function seedBlocked(ddb: DynamoDBDocumentClient, t: Tables, b: string, deps: string[]): Promise<void> {
  await ddb.send(new PutCommand({
    TableName: t.tasks,
    Item: { task_id: b, status: 'BLOCKED', user_id: 'u1', repo: 'org/app', depends_on: deps, pending_deps: new Set(deps) },
  }));
  for (const d of deps) {
    await ddb.send(new PutCommand({ TableName: t.dependencies, Item: { pk: `task#${d}`, sk: `dependent#${b}` } }));
  }
}

describeEmulator('J1-1: concurrent release starts B exactly once (DynamoDB Local)', () => {
  const ddb = makeClient();
  let tables: Tables;

  beforeEach(async () => {
    tables = {
      tasks: await createTable(ddb, 'tasks', 'task_id'),
      dependencies: await createTable(ddb, 'deps', 'pk', 'sk'),
    };
  });
  afterEach(async () => dropTables(ddb, [tables.tasks, tables.dependencies]));

  test('10 concurrent deliveries of A COMPLETED: one SUBMITTED, one orchestrator start', async () => {
    await seedBlocked(ddb, tables, 'B', ['A']);
    const starts: string[] = [];
    const startTask = async (id: string) => { starts.push(id); };

    const results = await Promise.all(
      Array.from({ length: 10 }, () => applyDependencyOutcome(ddb, tables, done('A'), startTask)),
    );

    expect(starts).toEqual(['B']);
    expect(results.flatMap((r) => r.released)).toEqual(['B']);
    const b = (await ddb.send(new GetCommand({ TableName: tables.tasks, Key: { task_id: 'B' } }))).Item!;
    expect(b.status).toBe('SUBMITTED');
    expect(b.pending_deps).toBeUndefined();
    expect(b.dependency_base).toEqual({ task_id: 'A', branch: 'bgagent/A', sha: 'sha-A' });
  });

  test('diamond: B waits on A and C, both delivered twice at once: released once, only after both', async () => {
    await seedBlocked(ddb, tables, 'B', ['A', 'C']);
    const starts: string[] = [];
    const startTask = async (id: string) => { starts.push(id); };

    const onlyA = await applyDependencyOutcome(ddb, tables, done('A'), startTask);
    expect(onlyA.released).toEqual([]); // C still pending
    expect(starts).toEqual([]);

    await Promise.all([
      applyDependencyOutcome(ddb, tables, done('A'), startTask),
      applyDependencyOutcome(ddb, tables, done('C'), startTask),
      applyDependencyOutcome(ddb, tables, done('C'), startTask),
      applyDependencyOutcome(ddb, tables, done('A'), startTask),
    ]);
    expect(starts).toEqual(['B']);
  });
});
