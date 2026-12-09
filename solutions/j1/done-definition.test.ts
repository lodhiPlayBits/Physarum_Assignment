/**
 * J1 test 2: a COMPLETED task with a failed or unknown build does not release B.
 *
 * Pure: no AWS needed. COMPLETED is the agent's own claim (abca/agent/src/pipeline.py:1760-1785, accepted
 * by finalize at cdk/src/handlers/shared/orchestrator.ts:1163). ABCA's check `build_passed !== false`
 * (orchestration-reconcile.ts:85) lets an absent result through, and the agent writes None for an inert
 * build (pipeline.py:1714). The proposal's check, `status === 'COMPLETED'`, lets everything through.
 */
import { isSatisfied, planDependencyOutcome, TaskView } from '../e1/task-dependencies';

const base: TaskView = {
  task_id: 'A', status: 'COMPLETED', user_id: 'u1', repo: 'org/app',
  build_passed: true, head_sha: 'abc123', verified_pr_head_sha: 'abc123',
};

/** The check the AI proposal uses, and the one ABCA uses today, for contrast. */
const proposalCheck = (t: TaskView) => t.status === 'COMPLETED';
const abcaCheck = (t: TaskView) => t.status === 'COMPLETED' && t.build_passed !== false;

describe('J1-2: what "A is done" means', () => {
  test('COMPLETED, build passed, PR verified on GitHub at the recorded commit: releases B', () => {
    expect(planDependencyOutcome(base)).toEqual({ kind: 'release' });
  });

  test('COMPLETED with build_passed=false: B fails, not released (the proposal would release it)', () => {
    const a = { ...base, build_passed: false };
    expect(proposalCheck(a)).toBe(true);
    expect(planDependencyOutcome(a)).toEqual({ kind: 'fail', reason: 'DEPENDENCY_FAILED' });
  });

  test('COMPLETED with build_passed absent: not released (ABCA today would release it)', () => {
    const a = { ...base, build_passed: undefined };
    expect(abcaCheck(a)).toBe(true);
    expect(isSatisfied(a)).toBe(false);
    expect(planDependencyOutcome(a).kind).not.toBe('release');
  });

  test('COMPLETED but no PR on GitHub at the recorded commit: not released', () => {
    expect(isSatisfied({ ...base, verified_pr_head_sha: undefined })).toBe(false);
    expect(isSatisfied({ ...base, verified_pr_head_sha: 'moved-on' })).toBe(false);
    expect(isSatisfied({ ...base, head_sha: undefined, verified_pr_head_sha: undefined })).toBe(false);
  });

  test('a non-terminal record is ignored', () => {
    expect(planDependencyOutcome({ ...base, status: 'RUNNING' })).toEqual({ kind: 'ignore' });
  });
});
