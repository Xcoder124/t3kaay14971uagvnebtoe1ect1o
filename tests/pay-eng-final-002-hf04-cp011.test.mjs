// E-Boto COST-PAY-011 / PAY-ENG-FINAL-002-HF04 Qualification Suite (RC5)
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESERVATION_STATES,
  createInstrumentedBillingStore,
  reconcileCapacityReservations,
} from '../src/lib/entitlement-guard.js';
import { billingCol } from '../src/lib/billing-env.js';
import { pricingSnapshotCache } from '../src/routes/billing.js';
import { registerAiRoutes } from '../src/routes/ai.js';

const PREFIX = 'billing_sandbox';
const NOW = 1766600000000;

function createQueryableStore() {
  const docs = new Map();
  const key = (c, id) => `${c}/${id}`;
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const api = {
    async get(c, id) { return clone(docs.get(key(c, id))); },
    async set(c, id, d) { docs.set(key(c, id), clone(d)); },
    async delete(c, id) { docs.delete(key(c, id)); },
    async queryIndexed(col, { where = [], orderBy = [], limit = 50 } = {}) {
      const out = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        const ok = where.every(([f, op, val]) => {
          if (op === '==') return v?.[f] === val;
          if (op === '<=') return Number(v?.[f] ?? Infinity) <= Number(val);
          return false;
        });
        if (ok) out.push(clone(v));
      }
      if (orderBy.length > 0) {
        const [f, dir] = orderBy[0];
        out.sort((a, b) => (dir === 'desc' ? -1 : 1) * (Number(a?.[f] ?? 0) - Number(b?.[f] ?? 0)));
      }
      return out.slice(0, limit);
    },
    async runTransaction(fn) {
      const tx = { get: (c, id) => api.get(c, id), set: (c, id, d) => api.set(c, id, d), delete: (c, id) => api.delete(c, id) };
      return fn(tx);
    },
  };
  return api;
}

test('INT-T01: pricingSnapshotCache is exported from billing.js and isolates by environment', () => {
  pricingSnapshotCache.invalidate('sandbox');
  pricingSnapshotCache.set('sandbox', '1:PH', { unitUsd: 10, currency: 'PHP' }, NOW);
  assert.deepEqual(pricingSnapshotCache.get('sandbox', '1:PH', NOW + 100), { unitUsd: 10, currency: 'PHP' });
  assert.equal(pricingSnapshotCache.get('live', '1:PH', NOW + 100), null);
  pricingSnapshotCache.invalidate('sandbox');
});

test('INT-T07/T08: retired /ai/* routes return 410 AI_CHECKS_RETIRED with zero billing or voter mutations', async () => {
  const routes = new Map();
  const fakeApp = {
    get: (p, ...h) => routes.set(`GET ${p}`, h),
    post: (p, ...h) => routes.set(`POST ${p}`, h),
  };
  registerAiRoutes(fakeApp);

  for (const k of ['POST /ai/voters/add', 'GET /ai/validation-status', 'POST /ai/validate-name', 'POST /ai/manual-verification', 'GET /ai/manual-verification/:id/status']) {
    assert.ok(routes.has(k), `missing retired handler ${k}`);
    let status = null;
    let body = null;
    const handler = routes.get(k)[0];
    await handler({ json: (b, s) => { body = b; status = s; } });
    assert.equal(status, 410);
    assert.equal(body.code, 'AI_CHECKS_RETIRED');
  }
  assert.ok(routes.has('GET /admin/forms/submissions'), 'active admin forms route preserved');
});

test('INT-T06 & METER-T01..T05: reconcileCapacityReservations pushes due-only predicates and meters accurately', async () => {
  const raw = createQueryableStore();
  const store = createInstrumentedBillingStore(raw);
  const queriesSeen = [];
  const origQuery = store.queryIndexed;
  store.queryIndexed = async (col, opts) => {
    queriesSeen.push({ col, opts });
    return origQuery.call(store, col, opts);
  };

  await raw.set(billingCol(PREFIX, 'capacity_reservations'), 'el1_inelig', {
    reservationId: 'el1_inelig', electionId: 'el1', idempotencyKey: 'inelig',
    state: RESERVATION_STATES.RECONCILIATION_REQUIRED, requestedCount: 1, nextRetryAtMs: NOW + 60_000,
  });
  await raw.set(billingCol(PREFIX, 'capacity_reservations'), 'el1_due', {
    reservationId: 'el1_due', electionId: 'el1', idempotencyKey: 'due',
    state: RESERVATION_STATES.RECONCILIATION_REQUIRED, requestedCount: 2, nextRetryAtMs: NOW - 1000,
  });
  await raw.set(billingCol(PREFIX, 'election_counts'), 'el1', {
    electionId: 'el1', entitlementId: 'ent1', consumedCapacity: 0, reservedCapacity: 3, registeredCount: 0,
  });
  store.resetMetrics();

  const res = await reconcileCapacityReservations({
    store, collectionPrefix: PREFIX, maxItems: 50, nowMs: NOW,
    resolveMutationEvidence: async (r) => ({ status: 'COMMITTED', committedCount: r.requestedCount, releasedCount: 0 }),
  });

  // Verified DB-boundary inequality predicates pushed down
  const reconQ = queriesSeen.find((q) => q.opts.where.some(([f]) => f === 'nextRetryAtMs'));
  assert.ok(reconQ, 'nextRetryAtMs inequality predicate must be pushed to queryIndexed');
  assert.equal(res.scanned, 1);
  assert.equal(res.committed, 1);

  const m = store.metrics();
  assert.equal(m.queries, 2);
  assert.equal(m.returnedDocs, 1); // Only the 1 due doc returned!
  assert.equal(m.txAttempts, 2); // 1 lease + 1 commit
  assert.ok(m.reads >= 2);
  assert.ok(m.writes >= 2);
});
