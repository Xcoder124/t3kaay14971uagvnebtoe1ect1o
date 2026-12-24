// ACL-001 Adaptive Capacity Licensing Infrastructure — Automated Verification Suite
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;

import {
  ADAPTIVE_CAPACITY_CONFIG,
  buildAdaptiveLicenseQuote,
  buildCapacityExtensionQuote,
  computeBasePhpMinorForCapacity,
  computeExtensionBasePhpMinor,
  getAdaptiveCapacityConfig,
  validateCustomCapacity,
  validateExtensionCapacity,
} from '../src/lib/adaptive-pricing.js';
import {
  EXTENSION_ELIGIBILITY,
  buildCapacityExtensionRecord,
  evaluateLicenseExtensionEligibility,
  recomputeEffectiveCapacity,
  toPublicExtensionView,
} from '../src/lib/capacity-extension.js';
import { buildPricingSnapshot } from '../src/lib/pricing-snapshot.js';
import {
  buildFulfilledLicenseRecord,
  toPublicLicenseView,
} from '../src/lib/license-fulfillment.js';
import { createBillingService } from '../src/lib/billing-service.js';
import { ACCESS_STATES, PAYMENT_STATES, REVIEW_STATES } from '../src/lib/payment-state.js';

function createMemoryStore() {
  const cols = new Map();
  const getCol = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };
  return {
    _cols: cols,
    async get(col, id) {
      const v = getCol(col).get(id);
      return v ? structuredClone(v) : null;
    },
    async set(col, id, data) {
      getCol(col).set(id, structuredClone(data));
    },
    async queryIndexed(col, { where = [], orderBy = [], limit = 100 } = {}) {
      let rows = Array.from(getCol(col).values()).map((r) => structuredClone(r));
      for (const [field, op, value] of where) {
        if (op === '==') rows = rows.filter((r) => r[field] === value);
      }
      for (const [field, dir] of orderBy) {
        rows.sort((a, b) => {
          const av = a[field] ?? 0;
          const bv = b[field] ?? 0;
          return dir === 'DESCENDING' ? bv - av : av - bv;
        });
      }
      return rows.slice(0, limit);
    },
    async runTransaction(fn) {
      const tx = {
        get: async (col, id) => {
          const v = getCol(col).get(id);
          return v ? structuredClone(v) : null;
        },
        set: async (col, id, data) => {
          getCol(col).set(id, structuredClone(data));
        },
      };
      return fn(tx);
    },
  };
}

function makePhSnapshot(nowMs = Date.now()) {
  return buildPricingSnapshot({
    snapshotId: 'snap_ph_acl001',
    countryCode: 'PH',
    displayCurrency: 'PHP',
    paymentCurrency: 'USD',
    phpToDisplayRate: '1',
    displayToPaymentRate: '0.0175',
    fxFetchedAtMs: nowMs,
    nowMs,
  });
}

function makeUsSnapshot(nowMs = Date.now()) {
  return buildPricingSnapshot({
    snapshotId: 'snap_us_acl001',
    countryCode: 'US',
    displayCurrency: 'USD',
    paymentCurrency: 'USD',
    phpToDisplayRate: '0.0175',
    displayToPaymentRate: '1',
    fxFetchedAtMs: nowMs,
    localPpp: 1.0,
    phPpp: 19.5,
    pppFetchedAtMs: nowMs,
    nowMs,
  });
}

function makeEnv(overrides = {}) {
  return {
    PADDLE_ENVIRONMENT: 'sandbox',
    PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_test_acl001_000000000000',
    PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_test_secret_acl001',
    PADDLE_SANDBOX_CLIENT_TOKEN: 'test_client_token_acl001',
    BILLING_COLLECTION_PREFIX: 'billing_sandbox',
    BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
    ...overrides,
  };
}

test('ACL-T001: Canonical anchor prices preserved to the exact centavo', () => {
  assert.equal(computeBasePhpMinorForCapacity(1000), 24900n);
  assert.equal(computeBasePhpMinorForCapacity(3500), 49900n);
  assert.equal(computeBasePhpMinorForCapacity(7000), 99900n);
  assert.equal(computeBasePhpMinorForCapacity(15000), 199900n);
});

test('ACL-T002: Intermediate capacities interpolate cleanly and avoid tier jumps', () => {
  assert.equal(computeBasePhpMinorForCapacity(1500), 29900n); // PHP 299 vs Standard PHP 499
  assert.equal(computeBasePhpMinorForCapacity(2000), 34900n); // PHP 349
  assert.equal(computeBasePhpMinorForCapacity(10000), 137400n); // PHP 1,374
});

test('ACL-T003: Strict monotonicity across entire self-serve step grid', () => {
  let prev = 0n;
  for (let c = ADAPTIVE_CAPACITY_CONFIG.minCustomCapacity; c <= ADAPTIVE_CAPACITY_CONFIG.maxSelfServeCapacity; c += ADAPTIVE_CAPACITY_CONFIG.capacityStep) {
    const val = computeBasePhpMinorForCapacity(c);
    assert.ok(val > prev, `Expected price(${c})=${val} > prev=${prev}`);
    prev = val;
  }
});

test('ACL-T004: Enterprise threshold (> 15,000) is strictly blocked, never extrapolated', () => {
  const v = validateCustomCapacity(15050);
  assert.equal(v.ok, false);
  assert.equal(v.code, 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE');
  assert.throws(() => computeBasePhpMinorForCapacity(20000), /CAPACITY_REQUIRES_ENTERPRISE_QUOTE/);

  const extV = validateExtensionCapacity({ currentEffectiveCapacity: 14500, additionalCapacity: 1000 });
  assert.equal(extV.ok, false);
  assert.equal(extV.code, 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE');
});

test('ACL-T005: Path-independence & non-arbitrage on multi-step extensions', () => {
  const base = computeBasePhpMinorForCapacity(1000);
  const ext1 = computeExtensionBasePhpMinor({ currentEffectiveCapacity: 1000, additionalCapacity: 500 });
  const ext2 = computeExtensionBasePhpMinor({ currentEffectiveCapacity: 1500, additionalCapacity: 2000 });
  const upfront = computeBasePhpMinorForCapacity(3500);
  assert.equal(ext1, 5000n); // PHP 50.00
  assert.equal(ext2, 20000n); // PHP 200.00
  assert.equal(base + ext1 + ext2, upfront);
});

test('ACL-T006: Adaptive quote applies FX + bounded PPP exactly once', () => {
  const nowMs = Date.now();
  const snap = makeUsSnapshot(nowMs);
  const res = buildAdaptiveLicenseQuote({ capacity: 1500, snapshot: snap, nowMs });
  assert.equal(res.ok, true);
  assert.equal(res.quote.capacityType, 'custom');
  assert.equal(res.quote.registeredVoterCapacity, 1500);
  assert.equal(res.quote.electionAllowance, 1);
  assert.equal(res.quote.pppApplied, true);
  assert.ok(res.quote.pppFactorApplied >= 1 && res.quote.pppFactorApplied <= 3);
  assert.equal(res.quote.paymentCurrency, 'USD');
});

test('ACL-T007: Validation rejects invalid, negative, non-step, and below-min capacities', () => {
  assert.equal(validateCustomCapacity(0).ok, false);
  assert.equal(validateCustomCapacity(-500).ok, false);
  assert.equal(validateCustomCapacity(1500.5).ok, false);
  assert.equal(validateCustomCapacity(500).code, 'CAPACITY_BELOW_MINIMUM');
  assert.equal(validateCustomCapacity(1525).code, 'CAPACITY_STEP_INVALID');
  assert.equal(validateExtensionCapacity({ currentEffectiveCapacity: 1000, additionalCapacity: 25 }).code, 'EXTENSION_BELOW_MINIMUM');
  assert.equal(validateExtensionCapacity({ currentEffectiveCapacity: 1000, additionalCapacity: 125 }).code, 'EXTENSION_STEP_INVALID');
});

test('ACL-T008: Custom initial capacity license preserves immutable snapshot & electionAllowance=1', () => {
  const nowMs = Date.now();
  const order = {
    orderId: 'pi_custom_1500',
    uid: 'user_a',
    institutionId: 'inst_a',
    environment: 'sandbox',
    orderType: 'initial_license',
    capacityType: 'custom',
    tier: 1,
    planKey: 'essential',
    maxRegisteredVoters: 1500,
    countryCode: 'PH',
  };
  const ent = buildFulfilledLicenseRecord({
    order,
    projected: { P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', R_o: REVIEW_STATES.NONE },
    providerTxId: 'txn_01aaaaaaaaaaaaaaaaaaaa',
    envCfg: { environment: 'sandbox', entitlementActiveState: 'sandbox_paid' },
    nowMs,
  });
  assert.equal(ent.baseCapacity, 1500);
  assert.equal(ent.additionalCapacity, 0);
  assert.equal(ent.effectiveCapacity, 1500);
  assert.equal(ent.maximumRegisteredVoters, 1500);
  assert.equal(ent.capacityType, 'custom');
  assert.equal(ent.electionAllowance, 1);

  const dto = toPublicLicenseView({ order, entitlement: ent, envLabel: 'sandbox' });
  assert.equal(dto.baseCapacity, 1500);
  assert.equal(dto.additionalCapacity, 0);
  assert.equal(dto.effectiveCapacity, 1500);
  assert.equal(dto.capacityType, 'custom');
  assert.equal(dto.electionAllowance, 1);
  assert.equal(dto.extensionEligibility.eligible, true);
});

test('ACL-T009: Extension fulfillment updates effectiveCapacity without creating a second license or extra election allowance', async () => {
  const nowMs = Date.now();
  const store = createMemoryStore();
  const snap = makePhSnapshot(nowMs);
  await store.set('billing_sandbox_pricing_snapshots', snap.snapshotId, snap);

  const parentOrderId = 'pi_parent_essential_01';
  const parentOrder = {
    id: parentOrderId,
    orderId: parentOrderId,
    uid: 'user_a',
    institutionId: 'inst_a',
    environment: 'sandbox',
    orderType: 'initial_license',
    capacityType: 'fixed',
    tier: 1,
    planKey: 'essential',
    maxRegisteredVoters: 1000,
    P_o: PAYMENT_STATES.PAID,
    A_o: ACCESS_STATES.AVAILABLE,
    B_o: 'UNBOUND',
    R_o: REVIEW_STATES.NONE,
    createdAtMs: nowMs - 1000,
  };
  const parentEnt = buildFulfilledLicenseRecord({
    order: parentOrder,
    projected: { P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', R_o: REVIEW_STATES.NONE },
    providerTxId: 'txn_01parentaaaaaaaaaaaaaa',
    envCfg: { environment: 'sandbox', entitlementActiveState: 'sandbox_paid' },
    nowMs: nowMs - 1000,
  });
  await store.set('billing_sandbox_orders', parentOrderId, parentOrder);
  await store.set('billing_sandbox_entitlements', parentOrderId, parentEnt);

  const svc = createBillingService({ env: makeEnv(), store, clock: () => nowMs });
  const authUser = { uid: 'user_a', institutionId: 'inst_a' };

  // Quote extension (+500 voters)
  const qRes = await svc.quoteLicenseExtension({
    authUser,
    licenseId: parentOrderId,
    additionalCapacity: 500,
    edgeCountry: 'PH',
  });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body.quote.currentEffectiveCapacity, 1000);
  assert.equal(qRes.body.quote.additionalCapacity, 500);
  assert.equal(qRes.body.quote.proposedEffectiveCapacity, 1500);
  assert.equal(qRes.body.quote.basePhpMinor, '5000');
  assert.equal(qRes.body.quote.electionAllowanceDelta, 0);

  // Create extension intent (idempotent replay check)
  const c1 = await svc.createCapacityExtensionIntent({
    authUser,
    licenseId: parentOrderId,
    additionalCapacity: 500,
    edgeCountry: 'PH',
    clientNonce: 'ext-nonce-1',
  });
  const c2 = await svc.createCapacityExtensionIntent({
    authUser,
    licenseId: parentOrderId,
    additionalCapacity: 500,
    edgeCountry: 'PH',
    clientNonce: 'ext-nonce-1',
  });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 200);
  assert.equal(c2.body.idempotentReplay, true);
  assert.equal(c1.body.order.orderId, c2.body.order.orderId);

  // Verify extension record + recomputed capacity math
  const extOrder = await store.get('billing_sandbox_orders', c1.body.order.orderId);
  const extRec = buildCapacityExtensionRecord({
    extensionOrder: extOrder,
    parentEntitlement: parentEnt,
    projected: { P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', R_o: REVIEW_STATES.NONE },
    providerTxId: 'txn_01extaaaaaaaaaaaaaaaaa',
    nowMs,
  });
  await store.set('billing_sandbox_capacity_extensions', extRec.extensionId, extRec);

  const summary = recomputeEffectiveCapacity({
    baseCapacity: parentEnt.baseCapacity,
    extensions: [extRec, extRec], // duplicate replay must not double-count
  });
  assert.equal(summary.baseCapacity, 1000);
  assert.equal(summary.additionalCapacity, 500);
  assert.equal(summary.effectiveCapacity, 1500);
  assert.equal(summary.eligibleExtensionCount, 1);
  assert.equal(summary.electionAllowance, 1);

  // Still only 1 license exists in entitlements!
  assert.equal(store._cols.get('billing_sandbox_entitlements').size, 1);

  // History endpoint exposes extension record cleanly
  const hist = await svc.getLicenseCapacityHistory({ authUser, licenseId: parentOrderId });
  assert.equal(hist.status, 200);
  assert.equal(hist.body.baseCapacity, 1000);
  assert.equal(hist.body.additionalCapacity, 500);
  assert.equal(hist.body.effectiveCapacity, 1500);
  assert.equal(hist.body.electionAllowance, 1);
  assert.equal(hist.body.extensions.length, 1);
});

test('ACL-T010: Refunding/revoking an extension removes only that extension capacity; restricted parent blocks new extensions', () => {
  const baseCap = 1000;
  const extA = { extensionId: 'ext_1', additionalCapacity: 500, eligibilityStatus: EXTENSION_ELIGIBILITY.ELIGIBLE };
  const extB = { extensionId: 'ext_2', additionalCapacity: 1000, eligibilityStatus: EXTENSION_ELIGIBILITY.REVOKED };
  const summary = recomputeEffectiveCapacity({ baseCapacity: baseCap, extensions: [extA, extB] });
  assert.equal(summary.baseCapacity, 1000);
  assert.equal(summary.additionalCapacity, 500);
  assert.equal(summary.effectiveCapacity, 1500);
  assert.equal(summary.electionAllowance, 1);

  // Restricted parent license must reject new extension attempts
  const revCheck = evaluateLicenseExtensionEligibility({
    order: { environment: 'sandbox', P_o: PAYMENT_STATES.REFUNDED, A_o: ACCESS_STATES.REVOKED, R_o: REVIEW_STATES.NONE },
    entitlement: { environment: 'sandbox', A_o: ACCESS_STATES.REVOKED, baseCapacity: 1000 },
    envLabel: 'sandbox',
  });
  assert.equal(revCheck.eligible, false);
  assert.equal(revCheck.code, 'LICENSE_REVOKED');

  const reviewCheck = evaluateLicenseExtensionEligibility({
    order: { environment: 'sandbox', P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.PAYMENT_REVIEW, R_o: REVIEW_STATES.AMOUNT_MISMATCH },
    entitlement: { environment: 'sandbox', A_o: ACCESS_STATES.PAYMENT_REVIEW, baseCapacity: 1000 },
    envLabel: 'sandbox',
  });
  assert.equal(reviewCheck.eligible, false);
  assert.equal(reviewCheck.code, 'LICENSE_UNDER_REVIEW');
});

test('ACL-T011: Cross-account and cross-environment isolation on extension routes', async () => {
  const nowMs = Date.now();
  const store = createMemoryStore();
  const snap = makePhSnapshot(nowMs);
  await store.set('billing_sandbox_pricing_snapshots', snap.snapshotId, snap);

  const parentOrderId = 'pi_owned_by_a';
  const parentOrder = {
    id: parentOrderId,
    orderId: parentOrderId,
    uid: 'user_a',
    institutionId: 'inst_a',
    environment: 'sandbox',
    tier: 1,
    maxRegisteredVoters: 1000,
    P_o: PAYMENT_STATES.PAID,
    A_o: ACCESS_STATES.AVAILABLE,
    B_o: 'UNBOUND',
    R_o: REVIEW_STATES.NONE,
  };
  const parentEnt = buildFulfilledLicenseRecord({
    order: parentOrder,
    projected: { P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', R_o: REVIEW_STATES.NONE },
    providerTxId: 'txn_01owneraaaaaaaaaaaaaaa',
    envCfg: { environment: 'sandbox', entitlementActiveState: 'sandbox_paid' },
    nowMs,
  });
  await store.set('billing_sandbox_orders', parentOrderId, parentOrder);
  await store.set('billing_sandbox_entitlements', parentOrderId, parentEnt);

  const svc = createBillingService({ env: makeEnv(), store, clock: () => nowMs });
  const otherUser = { uid: 'user_b', institutionId: 'inst_b' };

  const q = await svc.quoteLicenseExtension({ authUser: otherUser, licenseId: parentOrderId, additionalCapacity: 500, edgeCountry: 'PH' });
  const c = await svc.createCapacityExtensionIntent({ authUser: otherUser, licenseId: parentOrderId, additionalCapacity: 500, edgeCountry: 'PH', clientNonce: 'x' });
  const h = await svc.getLicenseCapacityHistory({ authUser: otherUser, licenseId: parentOrderId });
  assert.equal(q.status, 404);
  assert.equal(c.status, 404);
  assert.equal(h.status, 404);
});

test('ACL-T012: Public config exposes invariants and safe extension DTO leaks no secrets/UIDs', () => {
  const cfg = getAdaptiveCapacityConfig();
  assert.equal(cfg.invariants.maxElectionsPerLicense, 1);
  assert.equal(cfg.invariants.extensionsGrantAdditionalElections, false);
  assert.equal(cfg.invariants.transferableCapacityAllowed, false);
  assert.equal(cfg.invariants.pooledCapacityAllowed, false);

  const dto = toPublicExtensionView({
    extensionId: 'ext_123',
    orderId: 'ext_123',
    licenseId: 'pi_parent',
    licenseReference: 'EBL-TTBCQ-TZ8GL',
    uid: 'secret_uid',
    institutionId: 'secret_inst',
    additionalCapacity: 500,
    effectiveCapacityBefore: 1000,
    effectiveCapacityAfter: 1500,
    paymentStatus: 'verified',
    fulfillmentStatus: 'applied',
    eligibilityStatus: 'eligible',
  });
  assert.equal(dto.electionAllowanceDelta, 0);
  assert.equal('uid' in dto, false);
  assert.equal('institutionId' in dto, false);
});
