// HS-ACL-001-HF02: Authoritative Pricing Snapshot Lifecycle Tests
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

import { createBillingService } from '../src/lib/billing-service.js';
import { createInMemoryTransactionalStore } from '../src/lib/billing-firestore.js';
import {
  buildPricingSnapshot,
  PRICING_ALGORITHM_VERSION,
  validatePricingSnapshot,
  DEFAULT_FX_MAX_AGE_MS,
} from '../src/lib/pricing-snapshot.js';

const SANDBOX_ENV = {
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_SANDBOX_API_KEY: 'test_sdbx_key_012345678901234567890',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_sandbox_secret_0123456789',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'test_client_token_0123456789',
  BILLING_COLLECTION_PREFIX: 'billing_sandbox',
  BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
};

const NOW_MS = Date.UTC(2026, 11, 24, 12, 0, 0);

function makeFixtureLoader({ phpToUsd = '0.0178', delayMs = 0, failWith = null, calls = [] } = {}) {
  return async (countryCode) => {
    calls.push(countryCode);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (failWith) {
      const err = new Error(failWith);
      err.code = failWith;
      throw err;
    }
    if (countryCode === 'PH') {
      return {
        countryCode: 'PH',
        displayCurrency: 'PHP',
        paymentCurrency: 'USD',
        phpToDisplayRate: '1',
        displayToPaymentRate: phpToUsd,
        fxFetchedAtMs: NOW_MS,
        pppFetchedAtMs: null,
        localPpp: null,
        phPpp: null,
      };
    }
    if (countryCode === 'US') {
      return {
        countryCode: 'US',
        displayCurrency: 'USD',
        paymentCurrency: 'USD',
        phpToDisplayRate: phpToUsd,
        displayToPaymentRate: '1',
        fxFetchedAtMs: NOW_MS,
        pppFetchedAtMs: NOW_MS,
        localPpp: 1.0,
        phPpp: 20.0,
      };
    }
    const err = new Error('BILLING_REGION_INVALID');
    err.code = 'BILLING_REGION_INVALID';
    throw err;
  };
}

function seedOwnedLicense(store, { id = 'ord_ext_001', uid = 'u_owner', baseCap = 1000 } = {}) {
  store.set('billing_sandbox_orders', id, {
    id,
    orderId: id,
    uid,
    institutionId: uid,
    environment: 'sandbox',
    status: 'paid',
    P_o: 'PAID',
    tier: 1,
    maxRegisteredVoters: baseCap,
    baseCapacity: baseCap,
  });
  store.set('billing_sandbox_entitlements', id, {
    entitlementId: id,
    orderId: id,
    uid,
    institutionId: uid,
    environment: 'sandbox',
    state: 'sandbox_paid',
    A_o: 'AVAILABLE',
    B_o: 'UNBOUND',
    tier: 1,
    maxRegisteredVoters: baseCap,
    baseCapacity: baseCap,
    effectiveCapacity: baseCap,
    additionalCapacity: 0,
    licenseReference: 'EBL-TEST-0001',
  });
}

test('PS-001/PS-017/PS-018: Empty snapshot collection auto-bootstraps on extension quote and reuses on second call', async () => {
  const store = createInMemoryTransactionalStore();
  seedOwnedLicense(store);
  const calls = [];
  const events = [];
  const svc = createBillingService({
    env: SANDBOX_ENV,
    store,
    clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ calls }),
    onSnapshotEvent: (e) => events.push(e.event),
  });

  // Verify initially empty
  const before = await store.queryIndexed('billing_sandbox_pricing_snapshots', { where: [['countryCode', '==', 'PH']] });
  assert.equal(before.length, 0);

  // First extension quote bootstraps snapshot automatically without visiting pricing page
  const res1 = await svc.quoteLicenseExtension({
    authUser: { uid: 'u_owner', institutionId: 'u_owner' },
    licenseId: 'ord_ext_001',
    additionalCapacity: 500,
    edgeCountry: 'PH',
  });
  assert.equal(res1.status, 200);
  assert.equal(res1.body.quote.currentEffectiveCapacity, 1000);
  assert.equal(res1.body.quote.proposedEffectiveCapacity, 1500);
  assert.equal(calls.length, 1);

  // Verify snapshot persisted in Firestore collection
  const after = await store.queryIndexed('billing_sandbox_pricing_snapshots', { where: [['countryCode', '==', 'PH']] });
  assert.equal(after.length, 1);
  assert.equal(after[0].countryCode, 'PH');
  assert.equal(after[0].environment, 'sandbox');
  assert.equal(after[0].algorithmVersion, PRICING_ALGORITHM_VERSION);

  // Verify no capacity was mutated by quotation alone
  const ent = await store.get('billing_sandbox_entitlements', 'ord_ext_001');
  assert.equal(ent.effectiveCapacity, 1000);

  // PS-002: Second request reuses persisted snapshot (0 new provider calls)
  const res2 = await svc.quoteLicenseExtension({
    authUser: { uid: 'u_owner', institutionId: 'u_owner' },
    licenseId: 'ord_ext_001',
    additionalCapacity: 1000,
    edgeCountry: 'PH',
  });
  assert.equal(res2.status, 200);
  assert.equal(calls.length, 1);
  assert.ok(events.includes('SNAPSHOT_NOT_FOUND'));
  assert.ok(events.includes('SNAPSHOT_PUBLICATION_SUCCEEDED'));
  assert.ok(events.includes('SNAPSHOT_CACHE_HIT'));
});

test('PS-003/PS-016: Initial custom-capacity quote bootstraps missing country-specific snapshot', async () => {
  const store = createInMemoryTransactionalStore();
  const calls = [];
  const svc = createBillingService({
    env: SANDBOX_ENV,
    store,
    clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ calls }),
  });

  const res = await svc.quoteAdaptiveCapacity({ capacity: 2500, edgeCountry: 'US' });
  assert.equal(res.status, 200);
  assert.equal(res.body.quote.displayCurrency, 'USD');
  assert.equal(calls.length, 1);

  const saved = await store.queryIndexed('billing_sandbox_pricing_snapshots', { where: [['countryCode', '==', 'US']] });
  assert.equal(saved.length, 1);
});

test('PS-004: Expired snapshot triggers fresh generation without overwriting historical snapshot', async () => {
  const store = createInMemoryTransactionalStore();
  const oldNow = NOW_MS - DEFAULT_FX_MAX_AGE_MS - 10_000;
  const oldSnap = buildPricingSnapshot({
    snapshotId: 'snap_sandbox_PH_old',
    environment: 'sandbox',
    countryCode: 'PH',
    displayCurrency: 'PHP',
    paymentCurrency: 'USD',
    phpToDisplayRate: '1',
    displayToPaymentRate: '0.0178',
    fxFetchedAtMs: oldNow,
    nowMs: oldNow,
  });
  await store.set('billing_sandbox_pricing_snapshots', oldSnap.snapshotId, oldSnap);

  const calls = [];
  const svc = createBillingService({
    env: SANDBOX_ENV,
    store,
    clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ calls }),
  });

  const res = await svc.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' });
  assert.equal(res.ok, true);
  assert.equal(res.reused, false);
  assert.notEqual(res.snapshot.snapshotId, oldSnap.snapshotId);
  assert.equal(calls.length, 1);

  // Old snapshot remains preserved
  const preserved = await store.get('billing_sandbox_pricing_snapshots', 'snap_sandbox_PH_old');
  assert.ok(preserved);
});

test('PS-005/PS-006/PS-007: validatePricingSnapshot rejects malformed, incompatible, and wrong-environment snapshots', () => {
  const valid = buildPricingSnapshot({
    snapshotId: 'snap_ok',
    environment: 'sandbox',
    countryCode: 'PH',
    displayCurrency: 'PHP',
    paymentCurrency: 'USD',
    phpToDisplayRate: '1',
    displayToPaymentRate: '0.0178',
    fxFetchedAtMs: NOW_MS,
    nowMs: NOW_MS,
  });
  assert.equal(validatePricingSnapshot(valid, { expectedCountry: 'PH', expectedEnvironment: 'sandbox', nowMs: NOW_MS }).ok, true);
  assert.equal(validatePricingSnapshot(valid, { expectedCountry: 'PH', expectedEnvironment: 'live', nowMs: NOW_MS }).error, 'SNAPSHOT_ENVIRONMENT_MISMATCH');
  assert.equal(validatePricingSnapshot(valid, { expectedCountry: 'US', expectedEnvironment: 'sandbox', nowMs: NOW_MS }).error, 'SNAPSHOT_INCOMPATIBLE');
  assert.equal(validatePricingSnapshot({ ...valid, algorithmVersion: 'legacy-v0' }, { expectedCountry: 'PH', nowMs: NOW_MS }).error, 'SNAPSHOT_INCOMPATIBLE');
  assert.equal(validatePricingSnapshot({ ...valid, tiers: [] }, { expectedCountry: 'PH', nowMs: NOW_MS }).error, 'SNAPSHOT_MALFORMED');
});

test('PS-008/PS-009/PS-010/PS-011: Distinct failure codes instead of SNAPSHOT_NOT_FOUND', async () => {
  // PS-010: FX provider failure
  const s1 = createInMemoryTransactionalStore();
  const svcFx = createBillingService({
    env: SANDBOX_ENV, store: s1, clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ failWith: 'BILLING_FX_UNAVAILABLE' }),
  });
  const rFx = await svcFx.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' });
  assert.equal(rFx.ok, false);
  assert.equal(rFx.error, 'BILLING_FX_UNAVAILABLE');

  // PS-011: PPP provider failure
  const s2 = createInMemoryTransactionalStore();
  const svcPpp = createBillingService({
    env: SANDBOX_ENV, store: s2, clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ failWith: 'BILLING_PPP_UNAVAILABLE' }),
  });
  const rPpp = await svcPpp.resolveActiveSnapshotForCountry({ edgeCountry: 'US' });
  assert.equal(rPpp.ok, false);
  assert.equal(rPpp.error, 'BILLING_PPP_UNAVAILABLE');

  // PS-008: Snapshot persistence failure
  const s3 = createInMemoryTransactionalStore();
  s3.set = async () => { throw new Error('FIRESTORE_WRITE_FAILED'); };
  const svcPub = createBillingService({
    env: SANDBOX_ENV, store: s3, clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader(),
  });
  const rPub = await svcPub.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' });
  assert.equal(rPub.ok, false);
  assert.equal(rPub.error, 'SNAPSHOT_PUBLICATION_FAILED');

  // PS-009: Firestore query failure
  const s4 = createInMemoryTransactionalStore();
  s4.queryIndexed = async () => { throw new Error('INDEX_MISSING'); };
  const svcQ = createBillingService({
    env: SANDBOX_ENV, store: s4, clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader(),
  });
  const rQ = await svcQ.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' });
  assert.equal(rQ.ok, false);
  assert.equal(rQ.error, 'SNAPSHOT_QUERY_FAILED');
});

test('PS-013/PS-014: Concurrent equivalent snapshot requests coalesce into single generation', async () => {
  const store = createInMemoryTransactionalStore();
  const calls = [];
  const svc = createBillingService({
    env: SANDBOX_ENV,
    store,
    clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ delayMs: 40, calls }),
  });

  const [a, b, c] = await Promise.all([
    svc.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' }),
    svc.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' }),
    svc.resolveActiveSnapshotForCountry({ edgeCountry: 'PH' }),
  ]);

  assert.equal(a.ok && b.ok && c.ok, true);
  assert.equal(a.snapshot.snapshotId, b.snapshot.snapshotId);
  assert.equal(b.snapshot.snapshotId, c.snapshot.snapshotId);
  assert.equal(calls.length, 1);
  const all = await store.queryIndexed('billing_sandbox_pricing_snapshots', { where: [['countryCode', '==', 'PH']] });
  assert.equal(all.length, 1);
});

test('PS-020/PS-021: Auth & license ownership enforced on extension quote before snapshot bootstrap', async () => {
  const store = createInMemoryTransactionalStore();
  seedOwnedLicense(store, { uid: 'u_owner' });
  const calls = [];
  const svc = createBillingService({
    env: SANDBOX_ENV,
    store,
    clock: () => NOW_MS,
    pricingInputLoader: makeFixtureLoader({ calls }),
  });

  const unauth = await svc.quoteLicenseExtension({
    authUser: null,
    licenseId: 'ord_ext_001',
    additionalCapacity: 500,
    edgeCountry: 'PH',
  });
  assert.equal(unauth.status, 401);

  const other = await svc.quoteLicenseExtension({
    authUser: { uid: 'u_intruder', institutionId: 'u_intruder' },
    licenseId: 'ord_ext_001',
    additionalCapacity: 500,
    edgeCountry: 'PH',
  });
  assert.equal(other.status, 404);
  assert.equal(calls.length, 0);
});
