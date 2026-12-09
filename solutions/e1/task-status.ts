/**
 * E1: the BLOCKED status added to ABCA's task status machine.
 *
 * Mirrors abca/cdk/src/constructs/task-status.ts (commit 681770d5). Only the
 * lines marked "E1" are new; everything else is copied unchanged, so this file
 * can be diffed against the original.
 */
export const TaskStatus = {
  PENDING_UPLOADS: 'PENDING_UPLOADS',
  BLOCKED: 'BLOCKED', // E1: waiting on depends_on; no compute, no concurrency slot
  QUEUED: 'QUEUED',
  SUBMITTED: 'SUBMITTED',
  HYDRATING: 'HYDRATING',
  RUNNING: 'RUNNING',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  FINALIZING: 'FINALIZING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  TIMED_OUT: 'TIMED_OUT',
} as const;

export type TaskStatusType = typeof TaskStatus[keyof typeof TaskStatus];

export const TERMINAL_STATUSES: readonly TaskStatusType[] = [
  TaskStatus.COMPLETED,
  TaskStatus.FAILED,
  TaskStatus.CANCELLED,
  TaskStatus.TIMED_OUT,
];

/** Pre-active: the task exists but holds no compute and no concurrency slot. */
export const PRE_ACTIVE_STATUSES: readonly TaskStatusType[] = [
  TaskStatus.PENDING_UPLOADS,
  TaskStatus.BLOCKED, // E1
  TaskStatus.QUEUED,
];

/** BLOCKED is deliberately NOT here: a blocked task must not count against admission. */
export const ACTIVE_STATUSES: readonly TaskStatusType[] = [
  TaskStatus.SUBMITTED,
  TaskStatus.HYDRATING,
  TaskStatus.RUNNING,
  TaskStatus.AWAITING_APPROVAL,
  TaskStatus.FINALIZING,
];

export const VALID_TRANSITIONS: Readonly<Record<TaskStatusType, readonly TaskStatusType[]>> = {
  // E1: a task with dependencies may wait for its uploads first, then for its dependencies.
  [TaskStatus.PENDING_UPLOADS]: [TaskStatus.SUBMITTED, TaskStatus.BLOCKED, TaskStatus.FAILED, TaskStatus.CANCELLED],
  // E1: released (SUBMITTED), a dependency failed (FAILED), a dependency or the user cancelled (CANCELLED).
  // There is no BLOCKED -> RUNNING: a released task goes through admission like any other.
  [TaskStatus.BLOCKED]: [TaskStatus.SUBMITTED, TaskStatus.FAILED, TaskStatus.CANCELLED],
  [TaskStatus.QUEUED]: [TaskStatus.SUBMITTED, TaskStatus.CANCELLED, TaskStatus.FAILED],
  [TaskStatus.SUBMITTED]: [TaskStatus.QUEUED, TaskStatus.HYDRATING, TaskStatus.FAILED, TaskStatus.CANCELLED],
  [TaskStatus.HYDRATING]: [TaskStatus.RUNNING, TaskStatus.AWAITING_APPROVAL, TaskStatus.FAILED, TaskStatus.CANCELLED],
  [TaskStatus.RUNNING]: [
    TaskStatus.AWAITING_APPROVAL,
    TaskStatus.FINALIZING,
    TaskStatus.CANCELLED,
    TaskStatus.TIMED_OUT,
    TaskStatus.FAILED,
  ],
  [TaskStatus.AWAITING_APPROVAL]: [TaskStatus.RUNNING, TaskStatus.CANCELLED, TaskStatus.FAILED],
  [TaskStatus.FINALIZING]: [TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.TIMED_OUT],
  [TaskStatus.COMPLETED]: [],
  [TaskStatus.FAILED]: [],
  [TaskStatus.CANCELLED]: [],
  [TaskStatus.TIMED_OUT]: [],
};

/** Same guard as transitionTask (abca/cdk/src/handlers/shared/orchestrator.ts:227-230). */
export function assertValidTransition(from: TaskStatusType, to: TaskStatusType): void {
  if (!VALID_TRANSITIONS[from].includes(to)) {
    throw new Error(`Invalid transition: ${from} -> ${to}`);
  }
}
