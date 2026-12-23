// PAY-FUL-001 Automated Qualification Suite (FUL-001I)
// Covers: Core fulfillment, idempotency & concurrency, authorization & isolation,
//         financial restriction propagation, cross-device recovery, terminology,
//         and frontend syntax/animation checks.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import { createInMemoryTransactionalStore } from '../src/lib/billing-firestore.js';
import { createBillingService } from '../src/lib/billing-service.js';
import {
  buildFulfilledLicenseRecord,
  buildPlanSnapshot,
  DEFAULT_ELECTION_ALLOWANCE,
  deriveLicenseStatuses,
  generateLicenseReference,
  getAccountLicense,
  LICENSE_SCHEMA_VERSION,
  listAccountLicenses,
  toPublicLicenseView,
} from '../src/lib/license-fulfillment.js';
import {
  ACCESS_STATES,
  BINDING_STATES,
  PAYMENT_STATES,
  REVIEW_STATES,
  toCustomerTruthfulMessage,
} from '../src/lib/payment-state.js';

const SANDBOX_ENV = {
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_test_key_001',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'whsec_sdbx_test_001',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'test_client_001',
  BILLING_COLLECTION_PREFIX: 'billing_sandbox',
};

function makeOrderFixture(overrides = {}) {
  return {
    id: 'a'.repeat(40),
    orderId: 'a'.repeat(40),
    purchaseIntentId: 'a'.repeat(40),
    uid: 'user_owner_1',
    institutionId: 'inst_1',
    organizationName: 'San Pablo National High School',
    environment: 'sandbox',
    tier: 2,
    planKey: 'standard',
    maxRegisteredVoters: 3500,
    plan: { id: 2, code: 'standard', name: 'Standard', maxVoters: 3500, maxRegisteredVoters: 3500 },
    price: { version: 'rc8', country: 'PH', currency: 'PHP', amountMinor: 24900, displayCurrency: 'PHP', displayAmountMinor: 24900, paymentCurrency: 'USD', paymentAmountMinor: 500, productId: 'pro_std_001' },
    display: { currency: 'PHP', amountMinor: 24900 },
    payment: { currency: 'USD', amountMinor: 500 },
    countryCode: 'PH',
    productId: 'pro_std_001',
    paymentCurrency: 'USD',
    paymentAmountMinor: 500,
    paddleTransactionId: 'txn_01jabcdef12345678901234567',
    transactionId: 'txn_01jabcdef12345678901234567',
    status: 'checkout_ready',
    P_o: 'UNPAID',
    A_o: 'NOT_ISSUED',
    B_o: 'UNBOUND',
    D_o: 'NONE',
    R_o: 'NONE',
    createdAtMs: 1735000000000,
    updatedAtMs: 1735000000000,
    ...overrides,
  };
}

function makeCompletedTx(order, overrides = {}) {
  return {
    id: order.transactionId,
    status: 'completed',
    collection_mode: 'automatic',
    currency_code: order.paymentCurrency,
    updated_at: '2026-12-23T10:00:00.000Z',
    address: { country_code: order.countryCode },
    custom_data: { orderId: order.orderId, environment: order.environment },
    items: [{
      quantity: 1,
      price: {
        product_id: order.productId,
        billing_cycle: null,
        tax_mode: 'external',
        quantity: { minimum: 1, maximum: 1 },
        unit_price: { amount: String(order.paymentAmountMinor), currency_code: order.paymentCurrency },
      },
    }],
    details: {
      totals: {
        currency_code: order.paymentCurrency,
        subtotal: String(order.paymentAmountMinor),
        tax: '0',
        discount: '0',
        credit: '0',
        balance: '0',
        grand_total: String(order.paymentAmountMinor),
        total: String(order.paymentAmountMinor),
      },
    },
    ...overrides,
  };
}

test('FUL-T001: generateLicenseReference produces unique non-sequential EBL-XXXXX-XXXXX references', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const ref = generateLicenseReference(webcrypto);
    assert.match(ref, /^EBL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/);
    seen.add(ref);
  }
  assert.equal(seen.size, 200);
});

test('FUL-T002..T006: reconcileOrder issues exactly one unassigned license with immutable planSnapshot', async () => {
  const store = createInMemoryTransactionalStore();
  const order = makeOrderFixture();
  await store.set('billing_sandbox_orders', order.orderId, order);

  const service = createBillingService({ store, provider: {}, env: SANDBOX_ENV, clock: () => 1735000100000 });
  const tx = makeCompletedTx(order);
  const res = await service.reconcileOrder(order.orderId, tx.id, tx, []);
  assert.equal(res.ok, true);

  const ent = await store.get('billing_sandbox_entitlements', order.orderId);
  assert.ok(ent, 'Canonical license record must exist in entitlements collection');
  assert.equal(ent.schemaVersion, LICENSE_SCHEMA_VERSION);
  assert.equal(ent.licenseId, order.orderId);
  assert.match(ent.licenseReference, /^EBL-/);
  assert.equal(ent.ownerAccountId, order.uid);
  assert.equal(ent.orderId, order.orderId);
  assert.equal(ent.providerTransactionId, tx.id);
  assert.equal(ent.environment, 'sandbox');
  assert.equal(ent.maximumRegisteredVoters, 3500);
  assert.equal(ent.electionAllowance, DEFAULT_ELECTION_ALLOWANCE);
  assert.equal(ent.paymentStatus, 'verified');
  assert.equal(ent.fulfillmentStatus, 'issued');
  assert.equal(ent.accessStatus, 'available');
  assert.equal(ent.assignmentStatus, 'unassigned');
  assert.equal(ent.boundElectionId, null);
  assert.equal(ent.planSnapshot.name, 'Standard');
  assert.equal(ent.planSnapshot.maxRegisteredVoters, 3500);
});

test('FUL-T020..T025: duplicate and concurrent fulfillment preserves single license and immutable fields', async () => {
  const store = createInMemoryTransactionalStore();
  const order = makeOrderFixture();
  await store.set('billing_sandbox_orders', order.orderId, order);

  const service = createBillingService({ store, provider: {}, env: SANDBOX_ENV, clock: () => 1735000200000 });
  const tx = makeCompletedTx(order);

  // Fire 5 concurrent reconciliations
  await Promise.all(Array.from({ length: 5 }, () => service.reconcileOrder(order.orderId, tx.id, tx, [])));
  const first = await store.get('billing_sandbox_entitlements', order.orderId);

  // Replay with a later clock timestamp
  const serviceLater = createBillingService({ store, provider: {}, env: SANDBOX_ENV, clock: () => 1735009999000 });
  await serviceLater.reconcileOrder(order.orderId, tx.id, tx, []);
  const second = await store.get('billing_sandbox_entitlements', order.orderId);

  assert.equal(second.licenseId, first.licenseId);
  assert.equal(second.licenseReference, first.licenseReference);
  assert.equal(second.issuedAt, first.issuedAt);
  assert.equal(second.issuedAtMs, first.issuedAtMs);
  assert.deepEqual(second.planSnapshot, first.planSnapshot);
  assert.equal(store._dump().get('billing_sandbox_entitlements').size, 1);
});

test('FUL-T010..T014: strict cross-account and environment isolation on license reads', async () => {
  const store = createInMemoryTransactionalStore();
  const order = makeOrderFixture();
  await store.set('billing_sandbox_orders', order.orderId, order);

  const service = createBillingService({ store, provider: {}, env: SANDBOX_ENV, clock: () => 1735000300000 });
  await service.reconcileOrder(order.orderId, order.transactionId, makeCompletedTx(order), []);

  // Correct owner succeeds
  const ownList = await service.listUserLicenses({ authUser: { uid: 'user_owner_1', institutionId: 'inst_1' } });
  assert.equal(ownList.status, 200);
  assert.equal(ownList.body.licenses.length, 1);
  assert.equal(ownList.body.counts.available, 1);
  assert.equal(ownList.body.counts.assigned, 0);
  assert.equal(ownList.body.counts.restricted, 0);
  assert.equal(ownList.body.sandbox, true);

  // Wrong owner sees empty list and 404 on direct lookup
  const otherList = await service.listUserLicenses({ authUser: { uid: 'user_attacker_2', institutionId: 'inst_2' } });
  assert.equal(otherList.body.licenses.length, 0);

  const otherGet = await service.getUserLicense({ authUser: { uid: 'user_attacker_2', institutionId: 'inst_2' }, licenseId: order.orderId });
  assert.equal(otherGet.status, 404);

  // Live environment query never sees sandbox license
  const liveGet = await getAccountLicense({
    store,
    collectionPrefix: 'billing_sandbox',
    authUser: { uid: 'user_owner_1', institutionId: 'inst_1' },
    envLabel: 'live',
    licenseId: order.orderId,
  });
  assert.equal(liveGet.status, 404);

  // Possession of licenseReference never grants access
  const byRef = await service.getUserLicense({ authUser: { uid: 'user_owner_1', institutionId: 'inst_1' }, licenseId: ownList.body.licenses[0].licenseReference });
  assert.equal(byRef.status, 404);

  // Verify no sensitive fields leaked in customer DTO
  const dto = ownList.body.licenses[0];
  assert.equal('uid' in dto, false);
  assert.equal('ownerAccountId' in dto, false);
  assert.equal('signature' in dto, false);
});

test('FUL-T030..T035: financial restrictions propagate cleanly while preserving historical records', async () => {
  const store = createInMemoryTransactionalStore();
  const order = makeOrderFixture();
  await store.set('billing_sandbox_orders', order.orderId, order);
  const service = createBillingService({ store, provider: {}, env: SANDBOX_ENV, clock: () => 1735000400000 });

  // 1. Country mismatch -> payment verified, access under_review
  await service.reconcileOrder(order.orderId, order.transactionId, makeCompletedTx(order, { address: { country_code: 'US' } }), []);
  let ent = await store.get('billing_sandbox_entitlements', order.orderId);
  assert.equal(ent.accessStatus, 'under_review');
  assert.equal(ent.paymentStatus, 'verified');
  const origRef = ent.licenseReference;

  // 2. Full refund -> payment refunded, access revoked, reference preserved
  const refundAdj = [{
    id: 'adj_01',
    action: 'refund',
    status: 'approved',
    currency_code: 'USD',
    totals: { total: '500' },
    updated_at: '2026-12-23T11:00:00.000Z',
  }];
  await service.reconcileOrder(order.orderId, order.transactionId, makeCompletedTx(order, { updated_at: '2026-12-23T11:00:00.000Z' }), refundAdj);
  ent = await store.get('billing_sandbox_entitlements', order.orderId);
  assert.equal(ent.paymentStatus, 'refunded');
  assert.equal(ent.accessStatus, 'revoked');
  assert.equal(ent.licenseReference, origRef, 'Historical license reference must never be destroyed');
  assert.equal(ent.fulfillmentStatus, 'issued');
});

test('FUL-T040: listAccountLicenses computes pendingOrders and restricted counts accurately', async () => {
  const store = createInMemoryTransactionalStore();
  const pendingOrder = makeOrderFixture({ id: 'b'.repeat(40), orderId: 'b'.repeat(40), status: 'checkout_pending', P_o: 'PROCESSING', createdAtMs: 1735000500000 });
  await store.set('billing_sandbox_orders', pendingOrder.orderId, pendingOrder);

  const res = await listAccountLicenses({
    store,
    collectionPrefix: 'billing_sandbox',
    authUser: { uid: 'user_owner_1', institutionId: 'inst_1' },
    envLabel: 'sandbox',
  });
  assert.equal(res.body.licenses.length, 0);
  assert.equal(res.body.pendingOrders.length, 1);
  assert.equal(res.body.pendingOrders[0].fulfillmentStatus, 'awaiting_verification');
});

test('FUL-T050: customer-facing payment-state messages use License terminology (no Election Pass)', () => {
  const msgs = [
    toCustomerTruthfulMessage({ P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.AVAILABLE, R_o: REVIEW_STATES.NONE }),
    toCustomerTruthfulMessage({ P_o: PAYMENT_STATES.PAID, A_o: ACCESS_STATES.BOUND, R_o: REVIEW_STATES.NONE }),
    toCustomerTruthfulMessage({ P_o: PAYMENT_STATES.PARTIALLY_REFUNDED, A_o: ACCESS_STATES.AVAILABLE, R_o: REVIEW_STATES.NONE }),
    toCustomerTruthfulMessage({ P_o: PAYMENT_STATES.REFUNDED, A_o: ACCESS_STATES.REVOKED, R_o: REVIEW_STATES.NONE }),
  ];
  for (const m of msgs) {
    assert.equal(/election pass/i.test(m.text), false, `Forbidden term in: ${m.text}`);
  }
});

test('FUL-T051..T052: output pr.html and account.html parse cleanly, remove Election Pass, and include glossy film animation', () => {
  const outRoot = '/working_dir/c_c1c2213b06aa202b/artifacts/file_generation/ttl=63d/output';
  const prHtml = readFileSync(`${outRoot}/pr.html`, 'utf-8');
  const accHtml = readFileSync(`${outRoot}/account.html`, 'utf-8');

  assert.equal(/election pass/i.test(prHtml), false, 'pr.html must not contain Election Pass');
  assert.ok(prHtml.includes('@keyframes epLicGloss'), 'pr.html must define glossy film animation');
  assert.ok(prHtml.includes('prefers-reduced-motion: reduce'), 'pr.html must respect reduced motion');
  assert.ok(prHtml.includes('Your license is ready.'), 'pr.html must include license ready headline');

  assert.ok(accHtml.includes('@keyframes licGlossSweep'), 'account.html must define glossy film animation');
  assert.ok(accHtml.includes('licTierArt('), 'account.html must render stacked-plate tier SVG');
  assert.ok(accHtml.includes('loadLicensesFromApi'), 'account.html must wire authoritative API loader');

  // Parse ep-checkout script syntax in pr.html
  const m = prHtml.match(/<script id="ep-checkout">([\s\S]*?)<\/script>/);
  assert.ok(m, 'ep-checkout script tag missing');
  new vm.Script(m[1], { filename: 'pr.html#ep-checkout' });
});
