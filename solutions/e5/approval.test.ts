/** E5 pure tests: the TypeScript hash matches the shared vectors that the Python hash also passes. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { actionHash, CanonicalAction, canonicalJson, Json } from './approval';

interface Vector { name: string; action: CanonicalAction; canonical: string; sha256: string }
const vectors: Vector[] = JSON.parse(readFileSync(join(__dirname, 'contracts', 'approval-hash-vectors.json'), 'utf8'));

describe('E5: action hash', () => {
  test.each(vectors.map((v) => [v.name, v] as const))('TypeScript matches the shared vector: %s', (_name, v) => {
    expect(canonicalJson(v.action as unknown as Json)).toBe(v.canonical);
    expect(actionHash(v.action)).toBe(v.sha256);
  });

  test('first vector canonical form, written by hand', () => {
    expect(canonicalJson(vectors[0].action as unknown as Json)).toBe(
      '{"args":{"amount_minor":"5000","currency":"EUR","order_id":"ORD-1001"},'
      + '"policy_version":"2026-12-01","subject":"conv-42","target":"order/ORD-1001",'
      + '"tenant_id":"t-a","tool":"issue_refund"}',
    );
  });

  test('key order does not change the hash; the amount does', () => {
    expect(vectors[0].sha256).toBe(vectors[1].sha256);
    expect(vectors[0].sha256).not.toBe(vectors[2].sha256);
  });

  test('floats are refused', () => {
    expect(() => canonicalJson({ amount: 50.5 })).toThrow('safe integers');
  });
});
