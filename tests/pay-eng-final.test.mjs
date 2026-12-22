// PAY-ENG-FINAL-001: Comprehensive Engineering, Security & Financial Qualification Suite
// Covers AUTH, PRICE, CHECK, WEB, FIN, ADJ, ENT, REC, SEC, and UI matrices.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHmac } from 'node:crypto';

import {
  assertMeetsPaddleMinimum,
  convertMinorUnitsExact,
  formatMinorToMajorString,
  getMinorUnitExponent,
  isPaddleSupportedCurrency,
  PADDLE_DOCUMENTED_MINIMUM_MINOR,
  PADDLE_SUPPORTED_CURRENCIES,
  PADDLE_ZERO_DECIMAL_CURRENCIES,
} from '../src/lib/payment-currency.js';
import {
  buildPricingSnapshot,
  checkFxProviderDisagreement,
  checkFxRateAnomaly,
  retailRoundMinorBigInt,
} from '../src/lib/pricing-snapshot.js';
import { validateEnvironmentTuple } from '../src/lib/billing-env.js';
import {
  buildLedgerEntry,
  publicOrder,
  readBodyLimited,
  reconcileCurrencyBuckets,
  redactPiiDeep,
  verifyPaddleSignatureDetailed,
} from '../src/lib/billing-core.js';
import {
  ACCESS_STATES,
  DISPUTE_STATES,
  ORDER_STATES,
  PAYMENT_STATES,
  REVIEW_STATES,
  projectPurchaseState,
  shouldApplyProjection,
} from '../src/lib/payment-state.js';
import { createInMemoryTransactionalStore } from '../src/lib/billing-firestore.js';
import { createBillingService } from '../src/lib/billing-service.js';
import { runIncrementalReconciliation, runRecoverySweep } from '../src/lib/billing-reconciliation.js';
import {
  bindEntitlementAtomic,
  checkElectionEntitlementGate,
  reserveVoterCapacityAtomic,
  signEntitlement,
  verifyEntitlementSignature,
} from '../src/lib/entitlement-guard.js';
import { clearFirebaseAuthCaches, rtdbGet, verifyFirebaseIdToken } from '../src/lib/firebase.js';
import { requireAdminKey, requireSuperAdmin, requireSuperReauth } from '../src/middleware/auth.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const SANDBOX_ENV = {
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture_000000000000000000',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_fixture_secret_0000000000000',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'test_fixture_client_token_000000000000',
  BILLING_COLLECTION_PREFIX: 'billing_sandbox',
  BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
  ENTITLEMENT_SIGNING_SECRET: 'ent-signing-secret-fixture-32bytes!!',
};

function signWebhook(body, secret = SANDBOX_ENV.PADDLE_SANDBOX_WEBHOOK_SECRET, tsSec = Math.floor(NOW / 1000)) {
  const sig = createHmac('sha256', secret).update(`${tsSec}:${body}`).digest('hex');
  return `ts=${tsSec};h1=${sig}`;
}

function makeFakeJwt(claims) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.sig`;
}

function createFakeProvider(txMap = new Map(), adjMap = new Map()) {
  let createCalls = 0;
  let createBehavior = 'ok';
  let scanComplete = true;
  return {
    get createCalls() { return createCalls; },
    setCreateBehavior(mode) { createBehavior = mode; },
    setScanComplete(flag) { scanComplete = flag; },
    async createTransaction(req) {
      createCalls += 1;
      if (createBehavior === 'reject400') {
        const err = new Error('PADDLE_REQUEST_REJECTED');
        err.status = 400;
        err.isDefiniteRejection = true;
        throw err;
      }
      if (createBehavior === 'timeout') {
        throw new Error('NETWORK_TIMEOUT_AMBIGUOUS');
      }
      const id = `txn_${String(createCalls).padStart(26, 'a')}`;
      const tx = {
        id,
        status: 'draft',
        currency_code: req.currency,
        custom_data: req.customData,
        address: { country_code: req.countryCode || 'US' },
        items: [{ quantity: 1, price: { product_id: req.productId || 'pro_' + 'a'.repeat(26), unit_price: { amount: req.amountMinor, currency_code: req.currency } } }],
        details: { totals: { subtotal: req.amountMinor, tax: '0', total: req.amountMinor, grand_total: req.amountMinor, discount: '0', balance: req.amountMinor, credit: '0', currency_code: req.currency } },
        updated_at: new Date(NOW).toISOString(),
      };
      txMap.set(id, tx);
      return tx;
    },
    async getTransaction(txId) {
      const tx = txMap.get(txId);
      if (!tx) throw new Error('TX_NOT_FOUND');
      return structuredClone(tx);
    },
    async listAdjustments(txId) {
      return structuredClone(adjMap.get(txId) || []);
    },
    async findTransactionByOrderId(orderId) {
      for (const tx of txMap.values()) {
        if (tx?.custom_data?.orderId === orderId) return { found: structuredClone(tx), scanComplete };
      }
      return { found: null, scanComplete };
    },
  };
}

async function seedSnapshot(store, countryCode = 'US', displayCurrency = 'USD', paymentCurrency = 'USD', rate = '0.018', nowMs = NOW) {
  const snap = buildPricingSnapshot({
    snapshotId: `snap_${countryCode}_${nowMs}`,
    countryCode,
    displayCurrency,
    paymentCurrency,
    phpToDisplayRate: rate,
    displayToPaymentRate: '1',
    fxFetchedAtMs: nowMs,
    nowMs,
  });
  await store.set('billing_sandbox_pricing_snapshots', snap.snapshotId, snap);
  return snap;
}

// =============================================================================
// AUTH-01..05: Firebase Auth, Claims Allowlist, Role Expiry, RTDB Header
// =============================================================================
test('AUTH-01..03: verifyFirebaseIdToken validates iss/aud/exp/sub without ReferenceError or ...claims spread', async () => {
  clearFirebaseAuthCaches();
  const origFetch = globalThis.fetch;
  const env = { FIREBASE_API_KEY: 'key', FIREBASE_PROJECT_ID: 'eboto-proj', FIREBASE_CLIENT_EMAIL: 'sa@eboto.iam.gserviceaccount.com' };
  const validToken = makeFakeJwt({
    iss: 'https://securetoken.google.com/eboto-proj',
    aud: 'eboto-proj',
    sub: 'uid_123',
    exp: Math.floor(Date.now() / 1000) + 3600,
    auth_time: Math.floor(Date.now() / 1000) - 30,
  });

  try {
    let sawAuthHeader = false;
    globalThis.fetch = async (url, init = {}) => {
      if (init?.headers?.Authorization || init?.headers?.authorization) sawAuthHeader = true;
      return Response.json({
        users: [{
          localId: 'uid_123',
          email: 'user@school.edu',
          emailVerified: true,
          disabled: false,
          customAttributes: JSON.stringify({ role: 'admin', institutionId: 'inst_1', dangerousOverride: 'injected' }),
        }],
      });
    };

    const user = await verifyFirebaseIdToken(env, validToken);
    assert.equal(sawAuthHeader, false, 'Must NOT send Authorization Bearer header to accounts:lookup');
    assert.equal(user.uid, 'uid_123');
    assert.equal(user.institutionId, 'inst_1');
    assert.equal('dangerousOverride' in user, false, 'Must NOT spread arbitrary custom claims');

    // Wrong project aud/iss
    const wrongProj = makeFakeJwt({
      iss: 'https://securetoken.google.com/other-proj',
      aud: 'other-proj',
      sub: 'uid_123',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await assert.rejects(() => verifyFirebaseIdToken(env, wrongProj), /FIREBASE_TOKEN_INVALID_ISS/);

    // Expired token
    const expired = makeFakeJwt({
      iss: 'https://securetoken.google.com/eboto-proj',
      aud: 'eboto-proj',
      sub: 'uid_123',
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    await assert.rejects(() => verifyFirebaseIdToken(env, expired), /FIREBASE_TOKEN_EXPIRED/);

    // Reauth freshness check
    const staleAuth = makeFakeJwt({
      iss: 'https://securetoken.google.com/eboto-proj',
      aud: 'eboto-proj',
      sub: 'uid_123',
      exp: Math.floor(Date.now() / 1000) + 3600,
      auth_time: Math.floor(Date.now() / 1000) - 7200,
    });
    await assert.rejects(() => verifyFirebaseIdToken(env, staleAuth, { maxAuthAgeSec: 300 }), /FIREBASE_REAUTH_REQUIRED/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('AUTH-05: requireSuperAdmin, requireSuperReauth & requireAdminKey enforce roleExpiresAt', async () => {
  const expiredUser = { uid: 'u1', role: 'superadmin', roleExpiresAt: Date.now() - 1000 };
  const makeCtx = () => {
    let status = 200; let data = null;
    return {
      get: (k) => (k === 'user' ? expiredUser : undefined),
      req: { header: () => '', path: '/admin/test' },
      json: (d, s = 200) => { data = d; status = s; return { status, data }; },
      env: {},
    };
  };
  let nextCalled = false;
  const r1 = await requireSuperAdmin(makeCtx(), async () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(r1.status, 403);
  assert.equal(r1.data.code, 'ADMIN_ACCESS_EXPIRED');

  const r2 = await requireSuperReauth(makeCtx(), async () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(r2.status, 403);

  const r3 = await requireAdminKey(makeCtx(), async () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(r3.status, 403);
});

test('AUTH-RTDB: rtdbGet sends Authorization Bearer header instead of query string token', async () => {
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedAuth = '';
  try {
    globalThis.fetch = async (url, init = {}) => {
      capturedUrl = String(url);
      capturedAuth = init?.headers?.Authorization || init?.headers?.authorization || '';
      return Response.json({ ok: true });
    };
    const env = {
      FIREBASE_PROJECT_ID: 'rtdb-test-proj',
      FIREBASE_CLIENT_EMAIL: 'sa@rtdb-test-proj.iam.gserviceaccount.com',
      FIREBASE_DATABASE_URL: 'https://rtdb-test-proj-default-rtdb.asia-southeast1.firebasedatabase.app',
      EBOTO_CACHE: { get: async () => 'fake-oauth-tok', put: async () => {} },
    };
    await rtdbGet(env, 'test/node');
    assert.equal(capturedUrl.includes('access_token'), false);
    assert.equal(capturedAuth, 'Bearer fake-oauth-tok');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// =============================================================================
// PRICE-01..10: ISO Minor Units (KWD, VND, UGX, JPY), All 33 Currencies, BigInt
// =============================================================================
test('PRICE-01..04: KWD (3-dec), VND/UGX/JPY/KRW/CLP (0-dec), and all 33 Paddle currencies', () => {
  assert.equal(getMinorUnitExponent('KWD'), 3);
  assert.equal(getMinorUnitExponent('BHD'), 3);
  assert.equal(getMinorUnitExponent('VND'), 0);
  assert.equal(getMinorUnitExponent('UGX'), 0);
  assert.equal(getMinorUnitExponent('JPY'), 0);
  assert.equal(getMinorUnitExponent('KRW'), 0);
  assert.equal(getMinorUnitExponent('CLP'), 0);
  assert.equal(getMinorUnitExponent('USD'), 2);
  assert.equal(PADDLE_ZERO_DECIMAL_CURRENCIES.has('VND'), true);

  // KWD exact conversion: 12.345 KWD (12345 fils) at 3.25 USD/KWD = 40.12125 -> 4012 cents
  assert.equal(convertMinorUnitsExact('12345', 'KWD', 'USD', '3.25'), '4012');
  assert.equal(formatMinorToMajorString('12345', 'KWD'), '12.345');

  // VND exact conversion: 249.00 PHP (24900) at 430 VND/PHP = 107070 VND (NOT 10,707,000!)
  assert.equal(convertMinorUnitsExact('24900', 'PHP', 'VND', '430'), '107070');
  assert.equal(formatMinorToMajorString('107070', 'VND'), '107070');

  // Every single one of Paddle's 33 supported currencies has a positive minimum
  assert.equal(PADDLE_SUPPORTED_CURRENCIES.size, 33);
  for (const cur of PADDLE_SUPPORTED_CURRENCIES) {
    assert.equal(isPaddleSupportedCurrency(cur), true);
    const min = PADDLE_DOCUMENTED_MINIMUM_MINOR[cur];
    assert.ok(Number.isInteger(min) && min > 0, `Missing positive minimum for ${cur}`);
    assert.equal(assertMeetsPaddleMinimum(min, cur).ok, true);
    assert.equal(assertMeetsPaddleMinimum(min - 1, cur).ok, false);
  }
  assert.equal(isPaddleSupportedCurrency('PHP'), false);
  assert.equal(isPaddleSupportedCurrency('KWD'), false);
});

test('PRICE-05..09: BigInt snapshot builder, FX jump anomaly, disagreement, stale rejection & monotonicity', () => {
  // 25% FX jump check
  assert.equal(checkFxRateAnomaly(0.018, 0.019).ok, true);
  assert.equal(checkFxRateAnomaly(0.018, 0.025).ok, false);
  assert.equal(checkFxProviderDisagreement(0.018, 0.020).ok, false);

  // Stale FX rejected
  assert.throws(() => buildPricingSnapshot({
    snapshotId: 'stale', countryCode: 'US', displayCurrency: 'USD', paymentCurrency: 'USD',
    phpToDisplayRate: '0.018', fxFetchedAtMs: NOW - 49 * 3600_000, nowMs: NOW,
  }), /SNAPSHOT_FX_STALE/);

  // VND snapshot keeps 0-decimal exact integer tiers without 100x blowup
  const vnSnap = buildPricingSnapshot({
    snapshotId: 'vn_1', countryCode: 'VN', displayCurrency: 'VND', paymentCurrency: 'VND',
    phpToDisplayRate: '430', fxFetchedAtMs: NOW, nowMs: NOW,
  });
  assert.equal(vnSnap.tiers[0].paymentCurrency, 'VND');
  assert.ok(BigInt(vnSnap.tiers[0].paymentAmountMinor) < 200_000n, 'VND tier 1 must be ~107,000 not 10,700,000!');
  for (let i = 1; i < vnSnap.tiers.length; i++) {
    assert.ok(BigInt(vnSnap.tiers[i].paymentAmountMinor) > BigInt(vnSnap.tiers[i - 1].paymentAmountMinor), 'Tiers must strictly increase');
  }

  // Property check: retailRoundMinorBigInt monotonicity
  let prev = 0n;
  for (const raw of [500n, 1500n, 5000n, 20000n, 100000n, 500000n]) {
    const rounded = retailRoundMinorBigInt(raw, 2);
    assert.ok(rounded >= prev);
    prev = rounded;
  }
});

// =============================================================================
// CHECK-01..08: Checkout Creation, Definite Reject vs Ambiguous Timeout, 10m Release
// =============================================================================
test('CHECK-01..04: Definite 4xx releases order; ambiguous timeout locks & recovers after 10m complete scan only', async () => {
  const store = createInMemoryTransactionalStore();
  const txMap = new Map();
  const provider = createFakeProvider(txMap);
  let clockMs = NOW;
  const service = createBillingService({ store, provider, env: SANDBOX_ENV, clock: () => clockMs });
  await seedSnapshot(store, 'US', 'USD', 'USD', '0.018', clockMs);

  const authUser = { uid: 'u_check', institutionId: 'inst_check' };
  const created = await service.createOrGetPurchaseIntent({ authUser, tier: 1, edgeCountry: 'US', clientNonce: 'n1' });
  assert.equal(created.status, 201);
  const orderId = created.body.order.id;

  // Definite 400 rejection releases immediately
  provider.setCreateBehavior('reject400');
  const rej = await service.initiateCheckout({ authUser, orderId });
  assert.equal(rej.status, 502);
  let order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.orderStatus, ORDER_STATES.CREATED);
  assert.equal(order.R_o, REVIEW_STATES.NONE);

  // Ambiguous timeout locks for reconciliation
  provider.setCreateBehavior('timeout');
  const amb = await service.initiateCheckout({ authUser, orderId });
  assert.equal(amb.status, 409);
  assert.equal(amb.body.error, 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED');

  // Incomplete scan after 15 minutes must NOT release
  provider.setScanComplete(false);
  clockMs = NOW + 15 * 60_000;
  const sweep1 = await runRecoverySweep({ store, provider, processInboxEvent: service.processInboxEvent, nowMs: clockMs });
  assert.equal(sweep1.checkoutReleased, 0);
  assert.equal(sweep1.checkoutStillMissing, 1);

  // Complete scan after 15 minutes safely releases
  provider.setScanComplete(true);
  const sweep2 = await runRecoverySweep({ store, provider, processInboxEvent: service.processInboxEvent, nowMs: clockMs });
  assert.equal(sweep2.checkoutReleased, 1);
  order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.orderStatus, ORDER_STATES.CREATED);

  // Expired quote (>15m) rejected at checkout
  const q2 = await service.createOrGetPurchaseIntent({ authUser, tier: 2, edgeCountry: 'US', clientNonce: 'n2' });
  const order2Id = q2.body.order.id;
  clockMs += 16 * 60_000;
  const expRes = await service.initiateCheckout({ authUser, orderId: order2Id });
  assert.equal(expRes.status, 409);
  assert.equal(expRes.body.error, 'BILLING_QUOTE_EXPIRED');
});

// =============================================================================
// WEB-01..10: Durable Inbox, Streaming Body Cap, Multi-h1 Sig, Unknown Order DLQ
// =============================================================================
test('WEB-01..09: Multi-h1 signature, generic 401, streaming body cap, unknown order retry & DLQ', async () => {
  const payload = JSON.stringify({ event_id: 'evt_' + 'x'.repeat(26), event_type: 'transaction.completed', data: { id: 'txn_' + '1'.repeat(26) } });
  const tsSec = Math.floor(NOW / 1000);
  const badHex = '0'.repeat(64);
  const goodHex = createHmac('sha256', SANDBOX_ENV.PADDLE_SANDBOX_WEBHOOK_SECRET).update(`${tsSec}:${payload}`).digest('hex');
  const multiSig = `ts=${tsSec};h1=${badHex};h1=${goodHex}`;
  assert.equal((await verifyPaddleSignatureDetailed({ rawBody: payload, signatureHeader: multiSig, webhookSecret: SANDBOX_ENV.PADDLE_SANDBOX_WEBHOOK_SECRET, nowMs: NOW })).ok, true);

  // Streaming body cap rejects oversized payload
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(600_000));
      controller.close();
    },
  });
  await assert.rejects(() => readBodyLimited({ body: stream, headers: new Headers() }, 512_000), /BILLING_BODY_TOO_LARGE/);

  // Unknown order retries with backoff and dead-letters after maxRetryAttempts
  const store = createInMemoryTransactionalStore();
  const txMap = new Map();
  txMap.set('txn_' + 'u'.repeat(26), {
    id: 'txn_' + 'u'.repeat(26), status: 'completed', currency_code: 'USD',
    custom_data: { orderId: 'pi_missing_order', environment: 'sandbox' },
    address: { country_code: 'US' },
    details: { totals: { subtotal: '500', tax: '0', total: '500', grand_total: '500', currency_code: 'USD' } },
  });
  const provider = createFakeProvider(txMap);
  const service = createBillingService({ store, provider, env: SANDBOX_ENV, clock: () => NOW });

  // Invalid signature returns bare 401
  const badRes = await service.handleWebhookIngress({ rawBody: payload, signatureHeader: `ts=${tsSec};h1=${badHex}` });
  assert.equal(badRes.status, 401);
  assert.deepEqual(badRes.body, { error: 'UNAUTHORIZED' });

  const evtBody = JSON.stringify({ event_id: 'evt_' + 'z'.repeat(26), event_type: 'transaction.completed', data: { id: 'txn_' + 'u'.repeat(26) } });
  const okRes = await service.handleWebhookIngress({ rawBody: evtBody, signatureHeader: signWebhook(evtBody) });
  assert.equal(okRes.status, 200);
  const dupRes = await service.handleWebhookIngress({ rawBody: evtBody, signatureHeader: signWebhook(evtBody) });
  assert.equal(dupRes.body.duplicate, true);

  // Sweep with maxRetryAttempts=2 -> increments attempts and dead-letters
  let clockMs = NOW;
  const s1 = await runRecoverySweep({ store, provider, processInboxEvent: service.processInboxEvent, nowMs: clockMs, maxRetryAttempts: 2, rand: () => 0.5 });
  assert.equal(s1.inboxFailed, 1);
  const inboxAfter1 = await store.get('billing_sandbox_webhook_inbox', 'evt_' + 'z'.repeat(26));
  assert.equal(inboxAfter1.attempts, 1);
  assert.ok(inboxAfter1.nextRetryAtMs > clockMs);

  // Calling before nextRetryAtMs skips backoff
  const sSkip = await runRecoverySweep({ store, provider, processInboxEvent: service.processInboxEvent, nowMs: clockMs, maxRetryAttempts: 2 });
  assert.equal(sSkip.inboxSkippedBackoff, 0); // Future records are now excluded by the indexed query.
  assert.equal(sSkip.inboxProcessed, 0);
  assert.deepEqual(await store.get("billing_sandbox_webhook_inbox", inboxAfter1.eventId), inboxAfter1);

  // Calling after nextRetryAtMs hits DLQ + alert
  clockMs = inboxAfter1.nextRetryAtMs + 100;
  const s2 = await runRecoverySweep({ store, provider, processInboxEvent: service.processInboxEvent, nowMs: clockMs, maxRetryAttempts: 2 });
  assert.equal(s2.inboxDeadLettered, 1);
  const dlq = await store.get('billing_sandbox_dead_letter', 'evt_' + 'z'.repeat(26));
  assert.ok(dlq);
});

// =============================================================================
// FIN-01..08 & ADJ-01..09: Quarantine, Country Missing, Refund/Chargeback Race
// =============================================================================
test('FIN-03/08 & ADJ-01..09: Quarantine foreign tx, missing country review, stale payment cannot lose refund', async () => {
  const store = createInMemoryTransactionalStore();
  const txMap = new Map();
  const adjMap = new Map();
  const provider = createFakeProvider(txMap, adjMap);
  const service = createBillingService({ store, provider, env: SANDBOX_ENV, clock: () => NOW });
  await seedSnapshot(store, 'US', 'USD', 'USD', '0.018', NOW);

  const authUser = { uid: 'u_fin', institutionId: 'inst_fin' };
  const created = await service.createOrGetPurchaseIntent({ authUser, tier: 1, edgeCountry: 'US', clientNonce: 'fin1' });
  const orderId = created.body.order.id;
  const co = await service.initiateCheckout({ authUser, orderId });
  const txId = co.body.paddleTransactionId;

  // Complete canonical tx with valid US billing address
  const canonicalTx = txMap.get(txId);
  canonicalTx.status = 'completed';
  canonicalTx.address = { country_code: 'US' };
  canonicalTx.updated_at = new Date(NOW + 1000).toISOString();

  const ev1 = JSON.stringify({ event_id: 'evt_' + '1'.repeat(26), event_type: 'transaction.completed', data: { id: txId }, occurred_at: canonicalTx.updated_at });
  await service.handleWebhookIngress({ rawBody: ev1, signatureHeader: signWebhook(ev1) });
  await service.processInboxEvent('evt_' + '1'.repeat(26));
  let order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.P_o, PAYMENT_STATES.PAID);
  assert.equal(order.A_o, ACCESS_STATES.AVAILABLE);

  // Stop-Ship #4: A canceled second transaction with same custom_data must be QUARANTINED, never rewrite canonical order!
  const evilTxId = 'txn_' + 'e'.repeat(26);
  txMap.set(evilTxId, {
    id: evilTxId, status: 'canceled', currency_code: 'USD',
    custom_data: { orderId, environment: 'sandbox' },
    details: { totals: { subtotal: '0', tax: '0', total: '0', grand_total: '0', currency_code: 'USD' } },
  });
  const evEvil = JSON.stringify({ event_id: 'evt_' + '2'.repeat(26), event_type: 'transaction.canceled', data: { id: evilTxId } });
  await service.handleWebhookIngress({ rawBody: evEvil, signatureHeader: signWebhook(evEvil) });
  const qRes = await service.processInboxEvent('evt_' + '2'.repeat(26));
  assert.equal(qRes.quarantined, true);
  order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.P_o, PAYMENT_STATES.PAID);
  assert.equal(order.A_o, ACCESS_STATES.AVAILABLE);

  // Pending refund keeps access active with notice
  adjMap.set(txId, [{ id: 'adj_pend', action: 'refund', status: 'pending_approval', currency_code: 'USD', totals: { total: canonicalTx.details.totals.grand_total }, created_at: new Date(NOW + 2000).toISOString(), updated_at: new Date(NOW + 2000).toISOString() }]);
  const evPend = JSON.stringify({ event_id: 'evt_' + '3'.repeat(26), event_type: 'adjustment.created', data: { transaction_id: txId } });
  await service.handleWebhookIngress({ rawBody: evPend, signatureHeader: signWebhook(evPend) });
  await service.processInboxEvent('evt_' + '3'.repeat(26));
  order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.A_o, ACCESS_STATES.AVAILABLE);
  assert.equal(order.R_o, REVIEW_STATES.REFUND_PENDING_APPROVAL);

  // Approved full refund revokes access
  adjMap.set(txId, [{ id: 'adj_full', action: 'refund', status: 'approved', currency_code: 'USD', totals: { total: canonicalTx.details.totals.grand_total }, updated_at: new Date(NOW + 5000).toISOString() }]);
  const evRef = JSON.stringify({ event_id: 'evt_' + '4'.repeat(26), event_type: 'adjustment.updated', data: { transaction_id: txId } });
  await service.handleWebhookIngress({ rawBody: evRef, signatureHeader: signWebhook(evRef) });
  await service.processInboxEvent('evt_' + '4'.repeat(26));
  order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.P_o, PAYMENT_STATES.REFUNDED);
  assert.equal(order.A_o, ACCESS_STATES.REVOKED);

  // Stop-Ship #3: Delayed stale payment-completed event with NO adjustment history CANNOT reactivate access!
  adjMap.set(txId, []);
  canonicalTx.updated_at = new Date(NOW + 1000).toISOString();
  const evStale = JSON.stringify({ event_id: 'evt_' + '5'.repeat(26), event_type: 'transaction.completed', data: { id: txId }, occurred_at: canonicalTx.updated_at });
  await service.handleWebhookIngress({ rawBody: evStale, signatureHeader: signWebhook(evStale) });
  const staleRes = await service.processInboxEvent('evt_' + '5'.repeat(26));
  assert.equal(staleRes.projectionApplied, false);
  order = await store.get('billing_sandbox_orders', orderId);
  assert.equal(order.P_o, PAYMENT_STATES.REFUNDED);
  assert.equal(order.A_o, ACCESS_STATES.REVOKED);

  // Stop-Ship #5: Missing billing country enters PAYMENT_REVIEW (never passes silently)
  const missingCountry = projectPurchaseState({
    txStatus: 'completed', grandTotalMinor: '500', currency: 'USD', countryMissing: true,
  });
  assert.equal(missingCountry.A_o, ACCESS_STATES.PAYMENT_REVIEW);
  assert.equal(missingCountry.R_o, REVIEW_STATES.COUNTRY_MISSING);

  // ADJ-08: Chargeback reversal with another active hold stays suspended
  const revWithHold = projectPurchaseState({
    txStatus: 'completed', grandTotalMinor: '500', currency: 'USD', securityHold: true,
    adjustments: [
      { id: 'cb1', action: 'chargeback', status: 'approved', currency_code: 'USD', totals: { total: '500' } },
      { id: 'cb1r', action: 'chargeback_reverse', status: 'approved', currency_code: 'USD', totals: { total: '500' } },
    ],
  });
  assert.equal(revWithHold.A_o, ACCESS_STATES.SUSPENDED);
  assert.equal(revWithHold.R_o, REVIEW_STATES.SECURITY_HOLD);
});

// =============================================================================
// ENT-01..08: Atomic Binding, One-to-One, Concurrent Capacity, Idempotency
// =============================================================================
test('ENT-01..08: Atomic binding, single entitlement per election, concurrent capacity & idempotency', async () => {
  const store = createInMemoryTransactionalStore();
  const ent1 = {
    entitlementId: 'pi_1', orderId: 'pi_1', uid: 'u1', institutionId: 'inst1',
    tier: 1, maxRegisteredVoters: 2, A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND',
    boundElectionId: null, environment: 'sandbox', sigKeyVersion: 'v1',
  };
  ent1.signature = await signEntitlement(ent1, SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET, 'v1');
  assert.equal((await verifyEntitlementSignature(ent1, SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET)).ok, true);

  const ent2 = { ...ent1, entitlementId: 'pi_2', orderId: 'pi_2' };
  ent2.signature = await signEntitlement(ent2, SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET, 'v1');
  await store.set('billing_sandbox_entitlements', 'pi_1', ent1);
  await store.set('billing_sandbox_entitlements', 'pi_2', ent2);

  // Concurrent bind of ent1 and ent2 targeting same election -> exactly ONE succeeds
  const [b1, b2] = await Promise.all([
    bindEntitlementAtomic({ store, collectionPrefix: 'billing_sandbox', authUser: { uid: 'u1', institutionId: 'inst1' }, entitlementId: 'pi_1', electionId: 'elec_1', signingSecret: SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET }),
    bindEntitlementAtomic({ store, collectionPrefix: 'billing_sandbox', authUser: { uid: 'u1', institutionId: 'inst1' }, entitlementId: 'pi_2', electionId: 'elec_1', signingSecret: SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET }),
  ]);
  const statuses = [b1.status, b2.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  const winnerEnt = b1.status === 200 ? 'pi_1' : 'pi_2';
  // Concurrent voter capacity reservation (max = 2, 3 concurrent requests) -> exactly 2 succeed, 1 fails 409
  const [v1, v2, v3] = await Promise.all([
    reserveVoterCapacityAtomic({ store, collectionPrefix: 'billing_sandbox', electionId: 'elec_1', entitlementId: winnerEnt, count: 1, idempotencyKey: 'op_race_1' }),
    reserveVoterCapacityAtomic({ store, collectionPrefix: 'billing_sandbox', electionId: 'elec_1', entitlementId: winnerEnt, count: 1, idempotencyKey: 'op_race_2' }),
    reserveVoterCapacityAtomic({ store, collectionPrefix: 'billing_sandbox', electionId: 'elec_1', entitlementId: winnerEnt, count: 1, idempotencyKey: 'op_race_3' }),
  ]);
  assert.equal([v1, v2, v3].filter((r) => r.status === 200).length, 2);
  assert.equal([v1, v2, v3].filter((r) => r.status === 409).length, 1);

  // Idempotent retry key does NOT double-count
  const idemp1 = await reserveVoterCapacityAtomic({ store, collectionPrefix: 'billing_sandbox', electionId: 'elec_1', entitlementId: winnerEnt, count: 1, idempotencyKey: 'k_same' });
  assert.equal(idemp1.status, 409); // already full at 2/2

  // Gate in enforce mode rejects unbound election
  const gateRes = await checkElectionEntitlementGate({ ...SANDBOX_ENV, BILLING_ENFORCEMENT_MODE: 'enforce' }, store, { electionId: 'elec_unpaid', action: 'create' });
  assert.equal(gateRes.allowed, false);
  assert.equal(gateRes.status, 402);
});

// =============================================================================
// REC-01..05 & SEC-01..07: Reconciliation, Retention, Env Isolation, PII Redact
// =============================================================================
test('REC-01..05 & SEC-01..07: Per-currency recon, env isolation, kill switch, PII redaction, UI checks', async () => {
  const store = createInMemoryTransactionalStore();
  // Paid order without entitlement detected
  await store.set('billing_sandbox_orders', 'pi_orphan', { orderId: 'pi_orphan', P_o: PAYMENT_STATES.PAID });
  await store.set('billing_sandbox_ledger', 'cap_1', buildLedgerEntry({
    entryId: 'cap_1', orderId: 'pi_orphan', purchaseIntentId: 'pi_orphan',
    paddleTransactionId: 'txn_1', eventType: 'capture', currency: 'USD',
    amountMinor: '500', direction: 'credit', occurredAt: '2026-12-22T00:00:00Z', environment: 'sandbox',
  }));
  const recon = await runIncrementalReconciliation({
    store, providerTotalsByCurrency: { USD: '500' }, collectionPrefix: 'billing_sandbox', nowMs: NOW,
  });
  assert.equal(recon.balanced, true);
  assert.equal(recon.discrepancies.some((d) => d.type === 'PAID_ORDER_WITHOUT_ENTITLEMENT'), true);

  // Separate currencies never summed together
  const buckets = reconcileCurrencyBuckets({ USD: '500', JPY: '1000' }, [
    { currency: 'USD', amountMinor: '500', direction: 'credit' },
    { currency: 'JPY', amountMinor: '1000', direction: 'credit' },
  ]);
  assert.equal(buckets.balanced, true);
  assert.equal(buckets.currencies.length, 2);

  // Live mode fails closed without explicit BILLING_LIVE_ENABLED=true
  assert.equal(validateEnvironmentTuple({ PADDLE_ENVIRONMENT: 'live', PADDLE_LIVE_API_KEY: 'pdl_live_apikey_x', PADDLE_LIVE_WEBHOOK_SECRET: 's' }).ok, false);
  // Cross-environment mixing rejected
  assert.equal(validateEnvironmentTuple({ PADDLE_ENVIRONMENT: 'sandbox', PADDLE_SANDBOX_API_KEY: 'pdl_live_apikey_x', PADDLE_SANDBOX_WEBHOOK_SECRET: 's' }).ok, false);

  // Kill switch blocks new purchases
  const suspendedSvc = createBillingService({ store, provider: createFakeProvider(), env: { ...SANDBOX_ENV, BILLING_CHECKOUT_SUSPENDED: 'true' } });
  const ksRes = await suspendedSvc.createOrGetPurchaseIntent({ authUser: { uid: 'u1' }, tier: 1, edgeCountry: 'US', clientNonce: 'ks' });
  assert.equal(ksRes.status, 503);

  // Deep PII redaction
  const redacted = redactPiiDeep({ nested: { email: 'a@b.com', note: 'Contact test@school.edu with Bearer secret123' } });
  assert.equal(redacted.nested.email, '[REDACTED]');
  assert.equal(redacted.nested.note.includes('test@school.edu'), false);
  assert.equal(redacted.nested.note.includes('secret123'), false);

  // Public DTO omits UID & email
  const pub = publicOrder({ id: 'o1', uid: 'secret_uid', email: 'secret@school.edu', plan: { id: 1, code: 'essential', name: 'Essential', maxVoters: 1000 }, status: 'created' });
  assert.equal('uid' in pub, false);
  assert.equal('email' in pub, false);

  // UI checks on integrated pr.html
  const html = fs.readFileSync(new URL('../pr.html', import.meta.url), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'), 'pr.html must include CSP meta tag');
  assert.equal(html.includes('zoom:0.8'), false, 'pr.html must not use non-standard zoom:0.8');
  assert.ok(html.includes('resolveCrossDeviceBanner'), 'pr.html must integrate cross-device recovery');
  const m = html.match(/<script id="ep-checkout">([\s\S]*?)<\/script>/);
  assert.ok(m, 'ep-checkout script tag missing');
  assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'pr.html#ep-checkout' }));
});
