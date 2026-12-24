import test from 'node:test';
import assert from 'node:assert/strict';
import { reserveExtension as R, applyExtension as A } from '../src/lib/capacity-ledger.js';
const base = 1000, lic = { effectiveCapacity: 1000 };
const ap = (l, id, qty, status, canceled) => ({ ...l, ...A(l, { base, extensionId: id, qty, status, canceled }) });
test('one pending purchase', () => {
  const l = { ...lic, ...R(lic, { base, orderId: 'a', qty: 500 }) };
  assert.throws(() => R(l, { base, orderId: 'b', qty: 500 }), /PENDING/);
  assert.equal(ap(l, 'a', 500, 'pending', true).pendingExtension, null);
});
test('replay, refund, reversal', () => {
  let l = ap(ap(lic, 'a', 500, 'eligible'), 'a', 500, 'eligible');
  assert.equal(l.effectiveCapacity, 1500);
  l = ap(l, 'a', 500, 'revoked');
  assert.deepEqual([l.effectiveCapacity, l.committedCapacity], [1000, 1500]);
  assert.equal(ap(l, 'a', 500, 'eligible').effectiveCapacity, 1500);
});
test('ceiling counts held capacity; history is not truncated', () => {
  let l = lic;
  for (let i = 0; i < 140; i++) l = ap(l, 'x' + i, 100, i ? 'eligible' : 'suspended');
  assert.equal(l.effectiveCapacity, 14900);
  assert.throws(() => R(l, { base, orderId: 'z', qty: 100 }), /CEILING/);
});
test('legacy extended license is not overwritten', () => {
  assert.throws(() => ap({ effectiveCapacity: 1500 }, 'b', 500, 'eligible'), /BACKFILL/);
});
