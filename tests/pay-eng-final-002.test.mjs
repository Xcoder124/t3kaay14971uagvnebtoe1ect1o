// PAY-ENG-FINAL-002: Individually Traceable Qualification Suite
// Covers F002-A (ASYNC-T01..T08), F002-G (POLICY), F002-B (ENT), F002-C (FIN),
// F002-D (PRICE), and F002-F/H (SEC/PRIV) invariants.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  DISPATCH_STATES,
  acquireInboxLease,
  dispatchInboxEvent,
  handleBillingQueueBatch,
  processInboxEventWithLease,
  recordInboxFailureFenced,
  renewInboxLease,
  requeueDeadLetterEvent,
} from '../src/lib/billing-queue.js';
import { createInMemoryTransactionalStore } from '../src/lib/billing-firestore.js';
import { createBillingService } from '../src/lib/billing-service.js';
import { runRecoverySweep } from '../src/lib/billing-reconciliation.js';
import { isRegionEligible, loadCommercialPolicy } from '../src/lib/billing-policy.js';
import {
  convertMinorUnitsExact,
  getMinorUnitExponent,
  isPaddleSupportedCurrency,
  MINIMUM_VERIFICATION_STATUS,
  PADDLE_DOCUMENTED_MINIMUM_MINOR,
} from '../src/lib/payment-currency.js';
import {
  ACCESS_STATES,
  ORDER_STATES,
  PAYMENT_STATES,
  projectPurchaseState,
  shouldApplyProjection,
} from '../src/lib/payment-state.js';
import {
  bindEntitlementAtomic,
  checkElectionEntitlementGate,
  reserveVoterCapacityAtomic,
  signEntitlement,
  verifyEntitlementSignature,
} from '../src/lib/entitlement-guard.js';

const NOW = Date.UTC(2026, 11, 22, 16, 0, 0);
const PREFIX = 'billing_sandbox';
const SANDBOX_ENV = {
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture_000000000000000000',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_fixture_secret_0000000000000',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'test_fixture_client_token_000000000000',
  BILLING_COLLECTION_PREFIX: PREFIX,
  BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
  ENTITLEMENT_SIGNING_SECRET: 'ent-signing-secret-fixture-32bytes!!',
};

function makeInboxDoc(eventId, overrides = {}) {
  return {
    eventId,
    eventType: 'transaction.completed',
    occurredAt: new Date(NOW).toISOString(),
    receivedAtMs: NOW,
    payloadHash: 'hash_' + eventId,
    rawPayload: JSON.stringify({ event_id: eventId, event_type: 'transaction.completed', data: { id: 'txn_' + 'a'.repeat(26) } }),
    rawPayloadExpiresAtMs: NOW + 14 * 86400000,
    status: 'PENDING',
    dispatchStatus: DISPATCH_STATES.PENDING_DISPATCH,
    dispatchAttempts: 0,
    dispatchedAtMs: null,
    lastDispatchError: null,
    attempts: 0,
    nextRetryAtMs: NOW,
    leaseId: null,
    fencingToken: 0,
    leaseUntilMs: null,
    lastError: null,
    ...overrides,
  };
}

// ─── F002-A: Durable Asynchronous Payment Processing ──────────────────────────

test('ASYNC-T01: Durable event persistence succeeds, queue dispatch fails, cron re-dispatches & recovers', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'a'.repeat(26);
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId));
  });

  const failingQueue = { send: async () => { throw new Error('QUEUE_OUTAGE'); } };
  const d1 = await dispatchInboxEvent({
    store, queue: failingQueue, collectionPrefix: PREFIX,
    eventId, eventType: 'transaction.completed', environment: 'sandbox', nowMs: NOW,
  });
  assert.equal(d1.dispatched, false);
  const afterFail = await store.get(`${PREFIX}_webhook_inbox`, eventId);
  assert.equal(afterFail.dispatchStatus, DISPATCH_STATES.DISPATCH_FAILED);
  assert.equal(afterFail.status, 'PENDING');

  const sentMessages = [];
  const healthyQueue = { send: async (msg) => { sentMessages.push(msg); } };
  const sweep = await runRecoverySweep({
    store,
    provider: {},
    queue: healthyQueue,
    environment: 'sandbox',
    collectionPrefix: PREFIX,
    nowMs: NOW + 1000,
    processInboxEvent: async (id) => {
      await store.runTransaction(async (tx) => {
        const cur = await tx.get(`${PREFIX}_webhook_inbox`, id);
        cur.status = 'PROCESSED';
        cur.leaseId = null;
        cur.leaseUntilMs = null;
        await tx.set(`${PREFIX}_webhook_inbox`, id, cur);
      });
      return { ok: true };
    },
  });
  assert.equal(sweep.inboxRedispatched, 1);
  assert.equal(sweep.inboxProcessed, 1);
  assert.equal(sentMessages.length, 1);
  // Queue message must only contain opaque references, never rawPayload
  assert.equal('rawPayload' in sentMessages[0], false);
  assert.equal(sentMessages[0].eventId, eventId);
});

test('ASYNC-T02: Duplicate queue delivery does not create duplicate fulfillment', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'b'.repeat(26);
  let fulfillments = 0;
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId));
  });

  const processFn = async (id, leaseCtx) => store.runTransaction(async (tx) => {
    const cur = await tx.get(`${PREFIX}_webhook_inbox`, id);
    if (!cur || cur.status === 'PROCESSED') return { skipped: true };
    if (cur.leaseId !== leaseCtx.leaseId || cur.fencingToken !== leaseCtx.fencingToken) return { ok: false, fenced: true };
    fulfillments += 1;
    cur.status = 'PROCESSED';
    cur.leaseId = null;
    cur.leaseUntilMs = null;
    await tx.set(`${PREFIX}_webhook_inbox`, id, cur);
    return { ok: true };
  });

  const acks = [0, 0];
  const batch = {
    messages: [
      { body: { eventId, eventType: 'transaction.completed', environment: 'sandbox' }, ack: () => { acks[0] += 1; } },
      { body: { eventId, eventType: 'transaction.completed', environment: 'sandbox' }, ack: () => { acks[1] += 1; } },
    ],
  };

  const res = await handleBillingQueueBatch({
    batch, store, processInboxEvent: processFn,
    collectionPrefix: PREFIX, expectedEnvironment: 'sandbox', nowMs: NOW, maxConcurrency: 2,
  });
  assert.equal(fulfillments, 1);
  assert.equal(res.acked, 2);
  assert.deepEqual(acks, [1, 1]);
});

test('ASYNC-T03: Consumer termination before financial commit recovers after lease expiry', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'c'.repeat(26);
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId));
  });

  // Worker 1 acquires lease and crashes before committing
  const lease1 = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW, leaseDurationMs: 10_000 });
  assert.ok(lease1);
  // While active, Worker 2 cannot acquire
  const blocked = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW + 5_000, leaseDurationMs: 10_000 });
  assert.equal(blocked, null);
  // After expiry, Worker 2 acquires with higher fencingToken
  const lease2 = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW + 15_000, leaseDurationMs: 10_000 });
  assert.ok(lease2);
  assert.ok(lease2.fencingToken > lease1.fencingToken);
});

test('ASYNC-T04 & ASYNC-T05: Expired lease stale worker is strictly fenced on commit, renewal, and failure recording', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'd'.repeat(26);
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId));
  });

  const lease1 = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW, leaseDurationMs: 5_000 });
  const lease2 = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW + 6_000, leaseDurationMs: 30_000 });
  assert.notEqual(lease1.leaseId, lease2.leaseId);

  // Stale worker renewal rejected
  const renewRes = await renewInboxLease({
    store, collectionPrefix: PREFIX, eventId,
    leaseId: lease1.leaseId, fencingToken: lease1.fencingToken, nowMs: NOW + 7_000,
  });
  assert.equal(renewRes.ok, false);
  assert.equal(renewRes.reason, 'STALE_LEASE_FENCED');

  // Stale worker failure recording fenced (cannot clobber lease2)
  const failRes = await recordInboxFailureFenced({
    store, collectionPrefix: PREFIX, eventId,
    leaseId: lease1.leaseId, fencingToken: lease1.fencingToken,
    attempts: lease1.attempts, reason: 'STALE_ERR', nowMs: NOW + 7_000,
  });
  assert.equal(failRes.fenced, true);
  assert.equal(failRes.updated, false);

  const live = await store.get(`${PREFIX}_webhook_inbox`, eventId);
  assert.equal(live.leaseId, lease2.leaseId);
  assert.equal(live.fencingToken, lease2.fencingToken);
});

test('ASYNC-T06: Retry scheduling enforces nextRetryAtMs backoff', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'e'.repeat(26);
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId));
  });

  const r1 = await processInboxEventWithLease({
    store, collectionPrefix: PREFIX, eventId, nowMs: NOW,
    rand: () => 0.9,
    processInboxEvent: async () => ({ ok: false, terminal: false, reason: 'ORDER_NOT_FOUND' }),
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.attempts, 1);
  assert.ok(r1.nextRetryAtMs > NOW);

  // Before nextRetryAtMs, lease acquisition is skipped
  const skipped = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: NOW + 10 });
  assert.equal(skipped, null);

  // At/after nextRetryAtMs, retry is permitted
  const ready = await acquireInboxLease({ store, collectionPrefix: PREFIX, eventId, nowMs: r1.nextRetryAtMs });
  assert.ok(ready);
});

test('ASYNC-T07: Dead-letter record, P1 alert, and controlled operator requeue', async () => {
  const store = createInMemoryTransactionalStore();
  const eventId = 'evt_' + 'f'.repeat(26);
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, makeInboxDoc(eventId, { attempts: 4 }));
  });

  const r = await processInboxEventWithLease({
    store, collectionPrefix: PREFIX, eventId, nowMs: NOW, maxRetryAttempts: 5,
    processInboxEvent: async () => ({ ok: false, terminal: false, reason: 'TRANSIENT_DOWN' }),
  });
  assert.equal(r.deadLetter, true);
  const dlq = await store.get(`${PREFIX}_dead_letter`, eventId);
  const alert = await store.get(`${PREFIX}_alerts`, `dlq_${eventId}`);
  assert.ok(dlq);
  assert.equal(alert.severity, 'P1');

  const rq = await requeueDeadLetterEvent({ store, collectionPrefix: PREFIX, eventId, operatorId: 'admin_1', nowMs: NOW + 5000 });
  assert.equal(rq.ok, true);
  const inboxAfter = await store.get(`${PREFIX}_webhook_inbox`, eventId);
  assert.equal(inboxAfter.status, 'PENDING');
  assert.equal(inboxAfter.attempts, 0);
  assert.equal(inboxAfter.dispatchStatus, DISPATCH_STATES.PENDING_DISPATCH);
});

test('ASYNC-T08: Queue consumer rejects cross-environment messages safely', async () => {
  let called = false;
  let acked = false;
  const res = await handleBillingQueueBatch({
    batch: { messages: [{ body: { eventId: 'evt_' + 'g'.repeat(26), environment: 'live' }, ack: () => { acked = true; } }] },
    store: createInMemoryTransactionalStore(),
    processInboxEvent: async () => { called = true; return { ok: true }; },
    collectionPrefix: PREFIX,
    expectedEnvironment: 'sandbox',
  });
  assert.equal(called, false);
  assert.equal(acked, true);
  assert.equal(res.ignored, 1);
});

// ─── F002-G: Versioned Commercial Policy Schema ─────────────────────────────

test('POLICY-F001..F010: Unconfigured owner policies block production approval & contradict auto-refund', () => {
  const devPolicy = loadCommercialPolicy({});
  assert.equal(devPolicy.enforcementMode, 'audit');
  assert.equal(devPolicy.partialRefundRevokeBps, null);
  assert.equal(devPolicy.productionApproved, false);
  assert.equal(devPolicy.preserveElectionData, true);
  assert.ok(devPolicy.missingProductionApprovals.includes('PARTIAL_REFUND_REVOKE_THRESHOLD_BPS'));

  // Contradiction check: auto-refund cannot be enabled without explicit approval
  assert.throws(
    () => loadCommercialPolicy({ BILLING_DUPLICATE_PAYMENT_MODE: 'auto_refund_enabled' }),
    /POLICY_AUTO_REFUND_REQUIRES_APPROVAL/
  );

  // Live rollout region check fails closed when unconfigured
  assert.equal(isRegionEligible(devPolicy, 'PH', { isLive: true }), false);
  assert.equal(isRegionEligible(devPolicy, 'PH', { isLive: false }), true);

  // Fully approved policy passes productionApproved check
  const approved = loadCommercialPolicy({
    BILLING_POLICY_VERSION: 'policy-v2-prod-1',
    BILLING_ENFORCEMENT_MODE: 'enforce',
    PARTIAL_REFUND_REVOKE_THRESHOLD_BPS: '5000',
    BILLING_LEGACY_INSTITUTION_MODE: 'grandfather_existing',
    BILLING_CAPACITY_RELEASE_MODE: 'no_release',
    BILLING_ROLLOUT_REGIONS: 'PH,US',
    BILLING_FINANCIAL_RETENTION_YEARS: '7',
  });
  assert.equal(approved.productionApproved, true);
  assert.equal(isRegionEligible(approved, 'US', { isLive: true }), true);
  assert.equal(isRegionEligible(approved, 'JP', { isLive: true }), false);
});

// ─── F002-B / F002-C / F002-D Spot Checks ───────────────────────────────────

test('PRICE-T01..T06: KWD 3-dec, VND/UGX 0-dec, and unverified currency tracking', () => {
  assert.equal(getMinorUnitExponent('KWD'), 3);
  assert.equal(getMinorUnitExponent('VND'), 0);
  assert.equal(getMinorUnitExponent('UGX'), 0);
  assert.equal(isPaddleSupportedCurrency('PHP'), false);
  assert.equal(MINIMUM_VERIFICATION_STATUS.DOCUMENTED.length, 10);
  assert.equal(MINIMUM_VERIFICATION_STATUS.REQUIRES_LIVE_API_CHECK.length, 23);
  assert.equal(convertMinorUnitsExact('1000', 'USD', 'JPY', '150.5'), '1505');
  assert.ok(PADDLE_DOCUMENTED_MINIMUM_MINOR.USD > 0);
});

test('FIN-T02 & FIN-T07: Stale completion cannot overwrite newer refund; chargeback reversal preserves other holds', () => {
  const projDecision = shouldApplyProjection({
    existingOrder: { lastProviderTxUpdatedAtMs: NOW + 10_000, P_o: PAYMENT_STATES.REFUNDED_FULL },
    incomingTxUpdatedAtMs: NOW,
    incomingP_o: PAYMENT_STATES.COMPLETED,
  });
  assert.equal(projDecision.apply, false);

  const reversed = projectPurchaseState({
    orderStatus: ORDER_STATES.PAYMENT_VERIFIED,
    P_o: PAYMENT_STATES.CHARGEBACK,
    A_o: ACCESS_STATES.REVOKED,
    expectedMinor: '1000',
    adjustments: [
      { id: 'adj_cb1', action: 'chargeback', status: 'approved', amountMinor: '1000', currency: 'USD' },
      { id: 'adj_cbr1', action: 'chargeback_reverse', status: 'approved', amountMinor: '1000', currency: 'USD' },
      { id: 'adj_rf1', action: 'refund', status: 'approved', amountMinor: '1000', currency: 'USD' },
    ],
  });
  assert.ok(reversed.A_o === ACCESS_STATES.REVOKED || reversed.A_o === ACCESS_STATES.NOT_ISSUED);
});

test('ENT-T06 & ENT-T13..T14: Audit vs Enforce gate and idempotent voter capacity reservation', async () => {
  const store = createInMemoryTransactionalStore();
  const auditGate = await checkElectionEntitlementGate(
    { ...SANDBOX_ENV, BILLING_ENFORCEMENT_MODE: 'audit' },
    store,
    { electionId: 'el_audit_1', action: 'create' }
  );
  assert.equal(auditGate.allowed, true);
  assert.equal(auditGate.mode, 'audit');

  const enforceGate = await checkElectionEntitlementGate(
    { ...SANDBOX_ENV, BILLING_ENFORCEMENT_MODE: 'enforce' },
    store,
    { electionId: 'el_enf_1', action: 'create' }
  );
  assert.equal(enforceGate.allowed, false);
  assert.equal(enforceGate.mode, 'enforce');

  const ent = {
    entitlementId: 'ord_cap_1', orderId: 'ord_cap_1', uid: 'u1',
    institutionId: 'inst_1', planId: 1, maxRegisteredVoters: 1000,
    A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', sigKeyVersion: 'v1',
  };
  ent.signature = await signEntitlement(ent, SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET);
  assert.equal((await verifyEntitlementSignature(ent, SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET)).ok, true);

  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_entitlements`, 'ord_cap_1', ent);
    await tx.set(`${PREFIX}_election_counts`, 'el_cap_1', { electionId: 'el_cap_1', entitlementId: 'ord_cap_1', registeredCount: 998 });
  });
  const b1 = await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX,
    authUser: { uid: 'u1', institutionId: 'inst_1' },
    entitlementId: 'ord_cap_1', electionId: 'el_cap_1',
    signingSecret: SANDBOX_ENV.ENTITLEMENT_SIGNING_SECRET, nowMs: NOW,
  });
  assert.equal(b1.status, 200);

  const r1 = await reserveVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId: 'el_cap_1', entitlementId: 'ord_cap_1', count: 2, idempotencyKey: 'op_1', nowMs: NOW });
  const r1Dup = await reserveVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId: 'el_cap_1', entitlementId: 'ord_cap_1', count: 2, idempotencyKey: 'op_1', nowMs: NOW });
  const rOver = await reserveVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId: 'el_cap_1', entitlementId: 'ord_cap_1', count: 1, idempotencyKey: 'op_2', nowMs: NOW });
  assert.equal(r1.status, 200);
  assert.equal(r1Dup.body.idempotentReplay, true);
  assert.equal(rOver.status, 409);
  assert.equal(rOver.body.error, 'voter_capacity_exceeded');
});
