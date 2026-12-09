/**
 * E1: cycle check for a batch submit, where several new tasks name each other.
 *
 * A single submit cannot form a cycle (dependencies must already exist and are immutable). A batch
 * (e.g. a CLI plan of five tasks) can, so it is validated before any row is written. Same algorithm as
 * ABCA's validateDag for Linear/Jira sub-issues (abca/cdk/src/handlers/shared/orchestration-dag.ts:82).
 */
export interface Node { readonly id: string; readonly depends_on: readonly string[] }

export type GraphCheck =
  | { ok: true; order: string[] }
  | { ok: false; reason: 'cycle'; ids: string[] };

/** Kahn's algorithm. Edges to ids outside the batch are existing tasks and are checked by validateDependencies. */
export function checkBatch(nodes: readonly Node[]): GraphCheck {
  const inBatch = new Set(nodes.map((n) => n.id));
  const remaining = new Map(nodes.map((n) => [n.id, n.depends_on.filter((d) => inBatch.has(d)).length]));
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    for (const d of n.depends_on) {
      if (inBatch.has(d)) dependents.set(d, [...(dependents.get(d) ?? []), n.id]);
    }
  }
  const ready = [...remaining].filter(([, c]) => c === 0).map(([id]) => id);
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const next of dependents.get(id) ?? []) {
      const left = remaining.get(next)! - 1;
      remaining.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  if (order.length === nodes.length) return { ok: true, order };
  return { ok: false, reason: 'cycle', ids: nodes.map((n) => n.id).filter((id) => !order.includes(id)).sort() };
}
