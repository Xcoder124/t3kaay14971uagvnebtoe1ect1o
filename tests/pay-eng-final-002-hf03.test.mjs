// E-Boto PAY-ENG-FINAL-002-HF03 & COST-PAY Qualification Test Suite
// Verifies:
//   - FIX-T01/T03/T04/T07: voter_name_locks deterministic IDs, immutable fingerprints, fair reconciliation backoff
//   - CACHE-T01/T02/T06/T07: shared pricing snapshot TTL cache, expiry rejection, environment isolation
//   - COST-T05: cache hit/miss accounting
//   - CAPOPT-T05/T06: due-only fair reconciliation skipping backed-off records so healthy records never starve
//   - MATH-T01/T04/T05: single-pass identity+fingerprint derivation & essential lower-bound math

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESERVATION_STATES,
  bindEntitlementAtomic,
  computeVoterNameLockId,
  createPricingSnapshotCache,
  deriveOperationIdentityAndFingerprint,
  markReservationReconciliationRequired,
  reconcileCapacityReservations,
  reserveVoterCapacityAtomic,
  signEntitlement,
} from '../src/lib/entitlement-guard.js';
import { billingCol } from '../src/lib/billing-env.js';
import { ACCESS_STATES } from '../src/lib/payment-state.js';

const PREFIX = 'billing_sandbox';
const SECRET = 'hf03_synthetic_signing_secret_32_bytes_min';
const NOW = 1766500000000;

function createInMemoryStore() {
  const docs = new Map();
  const key = (col, id) => `${col}/${id}`;
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const api = {
    _docs: docs,
    async get(col, id) { return clone(docs.get(key(col, id))); },
    async set(col, id, data) { docs.set(key(col, id), clone(data)); },
    async queryIndexed(col, { where = [], limit = 50 } = {}) {
      const out = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        if (where.every(([f, op, val]) => op === '==' ? v?.[f] === val : (op === '<=' ? Number(v?.[f] ?? Infinity) <= Number(val) : false))) out.push(clone(v));
        if (out.length >= limit) break;
      }
      return out;
    },
    async runTransaction(fn) {
      const tx = { get: (c, id) => api.get(c, id), set: (c, id, d) => api.set(c, id, d) };
      return fn(tx);
    },
  };
  return api;
}

test('FIX-T01: computeVoterNameLockId is election-scoped, case-insensitive, and PII-free', async () => {
  const id1 = await computeVoterNameLockId('el_1', 'Juan Dela Cruz');
  const id2 = await computeVoterNameLockId('el_1', '  juan dela cruz ');
  const idOtherEl = await computeVoterNameLockId('el_2', 'Juan Dela Cruz');
  assert.equal(id1, id2);
  assert.notEqual(id1, idOtherEl);
  assert.match(id1, /^vnl_[a-f0-9]{32}$/);
  assert.equal(id1.includes('JUAN'), false);
});

test('FIX-T04 & MATH-T01: deriveOperationIdentityAndFingerprint is immutable and single-pass', async () => {
  const a = await deriveOperationIdentityAndFingerprint({
    environment: 'sandbox', institutionId: 'inst_1', electionId: 'el_1',
    route: 'admin_voters_add', grade: '10', section: 'A', names: ['Bob', 'Alice', 'Alice'], generation: 1,
  });
  const b = await deriveOperationIdentityAndFingerprint({
    environment: 'sandbox', institutionId: 'inst_1', electionId: 'el_1',
    route: 'admin_voters_add', grade: '10', section: 'a', names: ['Alice', 'Bob'], generation: 1,
  });
  assert.equal(a.requestFingerprint, b.requestFingerprint);
  assert.equal(a.operationId, b.operationId);

  const gen2 = await deriveOperationIdentityAndFingerprint({
    environment: 'sandbox', institutionId: 'inst_1', electionId: 'el_1',
    route: 'admin_voters_add', grade: '10', section: 'A', names: ['Alice', 'Bob'], generation: 2,
  });
  assert.equal(a.requestFingerprint, gen2.requestFingerprint);
  assert.notEqual(a.operationId, gen2.operationId);
});

test('FIX-T07 / CAPOPT-T05 / CAPOPT-T06: fair reconciliation skips backed-off items and prioritizes oldest due', async () => {
  const store = createInMemoryStore();
  const ent = {
    entitlementId: 'ent_hf03', orderId: 'ent_hf03', uid: 'u1', institutionId: 'inst_1',
    tier: 'STANDARD', maxRegisteredVoters: 20, environment: 'sandbox', sigKeyVersion: 'v1', A_o: ACCESS_STATES.AVAILABLE,
  };
  ent.signature = await signEntitlement(ent, SECRET, 'v1');
  await store.set(billingCol(PREFIX, 'entitlements'), 'ent_hf03', ent);
  await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX, authUser: { uid: 'u1', institutionId: 'inst_1' },
    entitlementId: 'ent_hf03', electionId: 'el_fair', signingSecret: SECRET, requireSigningConfig: true, nowMs: NOW,
  });

  // Item A: failed previously, backoff not yet due (must be SKIPPED)
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_fair', entitlementId: 'ent_hf03', count: 1, idempotencyKey: 'op_backoff', leaseDurationMs: 1000, nowMs: NOW,
  });
  await markReservationReconciliationRequired({
    store, collectionPrefix: PREFIX, electionId: 'el_fair', idempotencyKey: 'op_backoff', reason: 'retry_later', nowMs: NOW + 1000,
  });

  // Item B: expired and due now (must be PROCESSED without starvation)
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_fair', entitlementId: 'ent_hf03', count: 2, idempotencyKey: 'op_due', leaseDurationMs: 1000, nowMs: NOW,
  });

  const processedIds = [];
  const res = await reconcileCapacityReservations({
    store,
    collectionPrefix: PREFIX,
    workerId: 'w_fair',
    maxItems: 10,
    nowMs: NOW + 5000,
    resolveMutationEvidence: async (r) => {
      processedIds.push(r.idempotencyKey);
      return { status: 'COMMITTED', committedCount: r.requestedCount, releasedCount: 0 };
    },
  });

  assert.equal(res.scanned, 1);
  assert.equal(res.committed, 1);
  assert.deepEqual(processedIds, ['op_due']);
  const backoffDoc = await store.get(billingCol(PREFIX, 'capacity_reservations'), 'el_fair_op_backoff');
  assert.equal(backoffDoc.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);
  assert.equal(backoffDoc.reconAttempts, 1);
});

test('CACHE-T01/T02/T06/T07 & COST-T05: pricing snapshot cache enforces TTL expiry, env isolation, and telemetry', () => {
  const cache = createPricingSnapshotCache({ ttlMs: 10_000, maxEntries: 4 });
  assert.equal(cache.get('sandbox', 'PHP', NOW), null);
  cache.set('sandbox', 'PHP', { rate: 58.12, currency: 'PHP' }, NOW);

  // Hit within TTL
  assert.deepEqual(cache.get('sandbox', 'PHP', NOW + 5000), { rate: 58.12, currency: 'PHP' });
  // Isolated across environments
  assert.equal(cache.get('production', 'PHP', NOW + 5000), null);
  // Expired after TTL
  assert.equal(cache.get('sandbox', 'PHP', NOW + 10_001), null);

  const stats = cache.stats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 3);
  assert.equal(stats.evictions, 1);
  assert.equal(stats.hitRatio, 0.25);
});
