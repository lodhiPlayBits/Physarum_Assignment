/**
 * J1 test 3: failures and cycles end instead of waiting forever.
 *
 * Pure: no AWS needed. The DynamoDB version of the cascade is in failure-chain.emulator.test.ts.
 * Under the proposal, B and C wait forever and are rescanned every minute, and a cycle never reports anything.
 */
import { checkBatch } from '../e1/graph';
import { planDependencyOutcome, TaskView, validateDependencies } from '../e1/task-dependencies';

const task = (id: string, extra: Partial<TaskView> = {}): TaskView =>
  ({ task_id: id, status: 'RUNNING', user_id: 'u1', repo: 'org/app', ...extra });
const loader = (tasks: TaskView[]) => async (ids: readonly string[]) =>
  new Map(tasks.filter((t) => ids.includes(t.task_id)).map((t) => [t.task_id, t]));

describe('J1-3a: failure and cancel end the chain', () => {
  test.each(['FAILED', 'TIMED_OUT'] as const)('A %s: dependents fail with DEPENDENCY_FAILED', (status) => {
    expect(planDependencyOutcome(task('A', { status }))).toEqual({ kind: 'fail', reason: 'DEPENDENCY_FAILED' });
  });

  test('A CANCELLED: dependents are cancelled, not failed', () => {
    expect(planDependencyOutcome(task('A', { status: 'CANCELLED' }))).toEqual({ kind: 'cancel', reason: 'DEPENDENCY_CANCELLED' });
  });

  test('A -> B -> C: B failing because of A fails C in turn (B is now a terminal record)', () => {
    const b = task('B', { status: 'FAILED' });
    expect(planDependencyOutcome(b)).toEqual({ kind: 'fail', reason: 'DEPENDENCY_FAILED' });
  });

  test('submitting against an already-failed dependency is refused with 409, so nothing waits', async () => {
    const v = await validateDependencies({ user_id: 'u1' }, 'org/app', ['A'], loader([task('A', { status: 'FAILED' })]));
    expect(v).toEqual({ ok: false, error: { code: 409, reason: 'DEPENDENCY_FAILED', task_id: 'A' } });
  });
});

describe('J1-3b: cycles are rejected before anything is written', () => {
  test('batch submit with A <-> B is rejected as a cycle', () => {
    expect(checkBatch([{ id: 'A', depends_on: ['B'] }, { id: 'B', depends_on: ['A'] }]))
      .toEqual({ ok: false, reason: 'cycle', ids: ['A', 'B'] });
  });

  test('a longer cycle hidden behind a valid task is found; the valid task is not blamed', () => {
    const r = checkBatch([
      { id: 'root', depends_on: [] },
      { id: 'X', depends_on: ['root', 'Z'] },
      { id: 'Y', depends_on: ['X'] },
      { id: 'Z', depends_on: ['Y'] },
    ]);
    expect(r).toEqual({ ok: false, reason: 'cycle', ids: ['X', 'Y', 'Z'] });
  });

  test('a valid batch gives a start order', () => {
    expect(checkBatch([{ id: 'B', depends_on: ['A'] }, { id: 'A', depends_on: [] }])).toEqual({ ok: true, order: ['A', 'B'] });
  });

  test('single submit: a dependency must already exist, so naming a future task (the only way to close a cycle) is 404', async () => {
    const v = await validateDependencies({ user_id: 'u1' }, 'org/app', ['B'], loader([task('A')]));
    expect(v).toEqual({ ok: false, error: { code: 404, reason: 'DEPENDENCY_NOT_FOUND', task_id: 'B' } });
  });

  test('other validation: duplicates/empty/too many 400, other owner 403, other repo 422, depth > 10 400', async () => {
    const tasks = [task('A'), task('O', { user_id: 'u2' }), task('R', { repo: 'org/other' }), task('D', { dependency_depth: 10 })];
    const v = (ids: string[]) => validateDependencies({ user_id: 'u1' }, 'org/app', ids, loader(tasks));
    expect((await v(['A', 'A'])).ok).toBe(false);
    expect(await v([])).toMatchObject({ error: { code: 400 } });
    expect(await v(['1', '2', '3', '4', '5', '6'])).toMatchObject({ error: { code: 400 } });
    expect(await v(['O'])).toMatchObject({ error: { code: 403 } });
    expect(await v(['R'])).toMatchObject({ error: { code: 422 } });
    expect(await v(['D'])).toMatchObject({ error: { code: 400, reason: 'TOO_DEEP' } });
    expect(await v(['A'])).toEqual({ ok: true, pending: ['A'], depth: 1 });
  });
});
