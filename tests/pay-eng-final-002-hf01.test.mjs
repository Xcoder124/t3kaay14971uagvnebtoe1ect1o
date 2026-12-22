// PAY-ENG-FINAL-002-HF01: Targeted Implementation Closure & Integrity Test Suite
// Individually traceable scenarios for HF-001..HF-011:
//   - CAP-T01..T13: Full RESERVED -> COMMITTED / RELEASED / RECONCILIATION_REQUIRED lifecycle
//   - AUD-T01..T05: Strict read-only audit-mode isolation
//   - AUTH-T01..T07: Mandatory signatures, key versions, strict institution ownership
//   - QUEUE-T02/T03/T08: Dispatch DB failure safety & real mid-sweep recovery interruption
//   - FIN-T01: Actual createBillingService().processInboxEvent executed through handleBillingQueueBatch

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESERVATION_STATES,
  bindEntitlementAtomic,
  checkElectionEntitlementGate,
  commitVoterCapacityAtomic,
  deriveVoterOperationId,
  markReservationReconciliationRequired,
  releaseVoterCapacityAtomic,
  reserveVoterCapacityAtomic,
  signEntitlement,
  verifyEntitlementSignature,
} from '../src/lib/entitlement-guard.js';
import { createInMemoryTransactionalStore } from '../src/lib/billing-firestore.js';
import { DISPATCH_STATES, dispatchInboxEvent, handleBillingQueueBatch } from '../src/lib/billing-queue.js';
import { runRecoverySweep } from '../src/lib/billing-reconciliation.js';
import { createBillingService } from '../src/lib/billing-service.js';
import { ACCESS_STATES, ORDER_STATES, PAYMENT_STATES } from '../src/lib/payment-state.js';

const NOW = Date.UTC(2026, 11, 22, 18, 0, 0);
const PREFIX = 'billing_sandbox';
const SECRET = 'hf01-ent-signing-secret-32-bytes!!';
const SANDBOX_ENV = {
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture_000000000000000000',
  PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_fixture_secret_0000000000000',
  PADDLE_SANDBOX_CLIENT_TOKEN: 'test_fixture_client_token_000000000000',
  BILLING_COLLECTION_PREFIX: PREFIX,
  BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
  ENTITLEMENT_SIGNING_SECRET: SECRET,
};

async function seedBoundEntitlement(store, {
  entId = 'ord_hf01_1',
  electionId = 'el_hf01_1',
  uid = 'u1',
  institutionId = 'inst_1',
  maxRegisteredVoters = 10,
  consumedCapacity = 0,
  reservedCapacity = 0,
} = {}) {
  const ent = {
    entitlementId: entId,
    orderId: entId,
    uid,
    institutionId,
    planId: 1,
    maxRegisteredVoters,
    environment: 'sandbox',
    A_o: ACCESS_STATES.AVAILABLE,
    B_o: 'UNBOUND',
    sigKeyVersion: 'v1',
  };
  ent.signature = await signEntitlement(ent, SECRET, 'v1');
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_entitlements`, entId, ent);
  });
  const bind = await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX,
    authUser: { uid, institutionId },
    entitlementId: entId, electionId,
    signingSecret: SECRET, nowMs: NOW,
  });
  assert.equal(bind.status, 200);
  if (consumedCapacity > 0 || reservedCapacity > 0) {
    await store.runTransaction(async (tx) => {
      await tx.set(`${PREFIX}_election_counts`, electionId, {
        electionId, entitlementId: entId, consumedCapacity, reservedCapacity, registeredCount: consumedCapacity,
      });
    });
  }
  return { entId, electionId };
}

// ─── HF01-B: Capacity Reservation Lifecycle ──────────────────────────────────

test('CAP-T01: Reservation increments reservedCapacity only; commit moves to consumedCapacity & registeredCount', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 10 });

  const r = await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 3, idempotencyKey: 'op_cap1', nowMs: NOW,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.state, RESERVATION_STATES.RESERVED);
  assert.equal(r.body.reservedCapacity, 3);
  assert.equal(r.body.consumedCapacity, 0);
  assert.equal(r.body.registeredCount, 0); // HF-001: NOT incremented before confirmed commit!

  const c = await commitVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_cap1', committedCount: 3, nowMs: NOW + 1000,
  });
  assert.equal(c.status, 200);
  assert.equal(c.body.state, RESERVATION_STATES.COMMITTED);
  assert.equal(c.body.reservedCapacity, 0);
  assert.equal(c.body.consumedCapacity, 3);
  assert.equal(c.body.registeredCount, 3);
});

test('CAP-T02 & CAP-T07: Confirmed failure releases capacity; double release is idempotent', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 10 });

  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 4, idempotencyKey: 'op_fail', nowMs: NOW,
  });
  // Ambiguous release without confirmedFailed: true must be rejected
  const blocked = await releaseVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_fail', confirmedFailed: false, nowMs: NOW + 500,
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, 'AMBIGUOUS_OUTCOME_REQUIRES_RECONCILIATION');

  const rel1 = await releaseVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_fail', confirmedFailed: true, reason: 'write_rejected', nowMs: NOW + 1000,
  });
  assert.equal(rel1.status, 200);
  assert.equal(rel1.body.state, RESERVATION_STATES.RELEASED);
  assert.equal(rel1.body.reservedCapacity, 0);
  assert.equal(rel1.body.consumedCapacity, 0);

  const rel2 = await releaseVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_fail', confirmedFailed: true, nowMs: NOW + 2000,
  });
  assert.equal(rel2.status, 200);
  assert.equal(rel2.body.idempotentReplay, true);
});

test('CAP-T03 & CAP-T13: Ambiguous/expired reservation moves to RECONCILIATION_REQUIRED and retains capacity', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 5 });

  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 3, idempotencyKey: 'op_amb', nowMs: NOW,
  });
  const marked = await markReservationReconciliationRequired({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_amb', reason: 'timeout_after_write', nowMs: NOW + 600_000,
  });
  assert.equal(marked.status, 200);
  assert.equal(marked.body.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);

  // Reserved capacity is STILL held so new requests cannot overbook!
  const over = await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 3, idempotencyKey: 'op_next', nowMs: NOW + 601_000,
  });
  assert.equal(over.status, 409);
  assert.equal(over.body.error, 'voter_capacity_exceeded');
});

test('CAP-T06, CAP-T08 & CAP-T09: Missing opId rejected, conflicting key reuse rejected, double commit idempotent', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 10 });

  // Missing operation identity
  const missing = await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 1, idempotencyKey: '', nowMs: NOW,
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error, 'OPERATION_ID_REQUIRED');

  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 2, idempotencyKey: 'op_stable', nowMs: NOW,
  });
  // Conflicting reuse with different count
  const conflict = await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 5, idempotencyKey: 'op_stable', nowMs: NOW + 100,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'IDEMPOTENCY_KEY_CONFLICT');

  // Double commit is idempotent
  const c1 = await commitVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_stable', nowMs: NOW + 200 });
  const c2 = await commitVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_stable', nowMs: NOW + 300 });
  assert.equal(c1.status, 200);
  assert.equal(c2.body.idempotentReplay, true);
  assert.equal(c1.body.consumedCapacity, 2);

  // Cannot release after commit
  const postCommitRel = await releaseVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_stable', confirmedFailed: true, nowMs: NOW + 400,
  });
  assert.equal(postCommitRel.status, 409);
  assert.equal(postCommitRel.body.error, 'CANNOT_RELEASE_COMMITTED_RESERVATION');
});

test('CAP-T10: Concurrent reservations at capacity boundary never exceed purchasedCapacity', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 5 });

  const results = await Promise.all([
    reserveVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 3, idempotencyKey: 'race_1', nowMs: NOW }),
    reserveVoterCapacityAtomic({ store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 3, idempotencyKey: 'race_2', nowMs: NOW }),
  ]);
  const wins = results.filter((r) => r.status === 200);
  const loses = results.filter((r) => r.status === 409);
  assert.equal(wins.length, 1);
  assert.equal(loses.length, 1);

  const counter = await store.get(`${PREFIX}_election_counts`, electionId);
  assert.equal(counter.consumedCapacity + counter.reservedCapacity, 3);
  assert.ok(counter.consumedCapacity + counter.reservedCapacity <= 5);
});

test('CAP-T11: Partial bulk registration commits confirmed, releases unused, keeps unresolved reserved', async () => {
  const store = createInMemoryTransactionalStore();
  const { entId, electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 10 });

  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, entitlementId: entId, count: 5, idempotencyKey: 'op_bulk', nowMs: NOW,
  });
  // 2 succeeded, 1 confirmed duplicate/failed, 2 ambiguous
  const partial = await commitVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId, idempotencyKey: 'op_bulk',
    committedCount: 2, releasedCount: 1, nowMs: NOW + 1000,
  });
  assert.equal(partial.status, 200);
  assert.equal(partial.body.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);
  assert.equal(partial.body.consumedCapacity, 2);
  assert.equal(partial.body.reservedCapacity, 2);
  assert.equal(partial.body.unresolvedCount, 2);
});

test('CAP-T09b: deriveVoterOperationId is deterministic regardless of name ordering', async () => {
  const id1 = await deriveVoterOperationId({ electionId: 'el1', grade: '10', section: 'A', names: ['Alice', 'Bob'], route: 'admin_voters_add' });
  const id2 = await deriveVoterOperationId({ electionId: 'el1', grade: '10', section: 'a', names: ['Bob', 'Alice'], route: 'admin_voters_add' });
  assert.equal(id1, id2);
  assert.ok(id1.startsWith('vop_'));
});

// ─── HF01-C: Strict Audit-Mode Isolation ─────────────────────────────────────

test('AUD-T01..T04: Audit mode is strictly read-only and NEVER mutates election_counts or capacity_reservations', async () => {
  const store = createInMemoryTransactionalStore();
  const { electionId } = await seedBoundEntitlement(store, { maxRegisteredVoters: 5, consumedCapacity: 4 });

  const auditRes = await checkElectionEntitlementGate(
    { ...SANDBOX_ENV, BILLING_ENFORCEMENT_MODE: 'audit' },
    store,
    { electionId, action: 'register_voter', additionalVoters: 3, idempotencyKey: 'audit_op_1', nowMs: NOW }
  );
  assert.equal(auditRes.allowed, true);
  assert.equal(auditRes.mutated, false);
  assert.equal(auditRes.auditWarning, 'voter_capacity_exceeded');

  // Verify authoritative counter & reservation table were NOT touched
  const counter = await store.get(`${PREFIX}_election_counts`, electionId);
  assert.equal(counter.consumedCapacity, 4);
  assert.equal(counter.reservedCapacity, 0);
  const resDoc = await store.get(`${PREFIX}_capacity_reservations`, `${electionId}_audit_op_1`);
  assert.equal(resDoc, null);
});

// ─── HF01-D: Entitlement Authorization Hardening ─────────────────────────────

test('AUTH-T01..T07: Missing/invalid signatures, unsupported key versions, and missing institution context denied', async () => {
  const baseEnt = {
    entitlementId: 'ord_auth_1', orderId: 'ord_auth_1', uid: 'u1',
    institutionId: 'inst_A', planId: 1, maxRegisteredVoters: 1000,
    environment: 'sandbox', A_o: ACCESS_STATES.AVAILABLE, B_o: 'UNBOUND', sigKeyVersion: 'v1',
  };

  // Missing signature rejected when requireSignature=true
  assert.equal((await verifyEntitlementSignature({ ...baseEnt, signature: '' }, SECRET, { requireSignature: true })).ok, false);
  // Unsupported key version rejected
  assert.equal((await verifyEntitlementSignature({ ...baseEnt, sigKeyVersion: 'v99', signature: 'abc' }, SECRET, { requireSignature: true })).reason, 'unsupported_key_version');
  // Unknown key version in keyMap rejected
  assert.equal((await verifyEntitlementSignature({ ...baseEnt, sigKeyVersion: 'v2', signature: 'abc' }, null, { requireSignature: true, keyMap: { v1: SECRET } })).reason, 'unknown_key_version');

  const store = createInMemoryTransactionalStore();
  // Unsigned entitlement blocked in bindEntitlementAtomic when signingSecret is configured
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_entitlements`, 'ord_auth_1', { ...baseEnt, signature: null });
  });
  const unsignedBind = await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX,
    authUser: { uid: 'u1', institutionId: 'inst_A' },
    entitlementId: 'ord_auth_1', electionId: 'el_auth_1',
    signingSecret: SECRET, nowMs: NOW,
  });
  assert.equal(unsignedBind.status, 403);
  assert.equal(unsignedBind.body.reason, 'signature_missing');

  // Signed entitlement with missing authUser.institutionId MUST be denied (HF-006)
  const signedEnt = { ...baseEnt, signature: await signEntitlement(baseEnt, SECRET, 'v1') };
  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_entitlements`, 'ord_auth_1', signedEnt);
  });
  const missingInstBind = await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX,
    authUser: { uid: 'u1' }, // missing institutionId!
    entitlementId: 'ord_auth_1', electionId: 'el_auth_1',
    signingSecret: SECRET, nowMs: NOW,
  });
  assert.equal(missingInstBind.status, 403);
  assert.equal(missingInstBind.body.error, 'INSTITUTION_CONTEXT_REQUIRED');

  // Cross-institution bind denied
  const wrongInstBind = await bindEntitlementAtomic({
    store, collectionPrefix: PREFIX,
    authUser: { uid: 'u1', institutionId: 'inst_B' },
    entitlementId: 'ord_auth_1', electionId: 'el_auth_1',
    signingSecret: SECRET, nowMs: NOW,
  });
  assert.equal(wrongInstBind.status, 403);
  assert.equal(wrongInstBind.body.error, 'INSTITUTION_OWNERSHIP_MISMATCH');
});

// ─── HF01-G: Queue Dispatch Failure Safety & Real ASYNC-T08 Interruption ─────

test('QUEUE-T02 & QUEUE-T03: dispatchInboxEvent never throws when DB fails before or after queue.send', async () => {
  const brokenStore = {
    runTransaction: async () => { throw new Error('FIRESTORE_DOWN'); },
  };
  const failingQueue = { send: async () => { throw new Error('QUEUE_DOWN'); } };
  const okQueue = { send: async () => {} };

  // QUEUE-T02: queue fails AND DB update fails -> must NOT throw
  const rFail = await dispatchInboxEvent({
    store: brokenStore, queue: failingQueue, collectionPrefix: PREFIX,
    eventId: 'evt_' + '1'.repeat(26), eventType: 'transaction.completed', environment: 'sandbox', nowMs: NOW,
  });
  assert.equal(rFail.dispatched, false);

  // QUEUE-T03: queue succeeds AND DB DISPATCHED update fails -> must NOT throw (HF-008 fix!)
  const rSucc = await dispatchInboxEvent({
    store: brokenStore, queue: okQueue, collectionPrefix: PREFIX,
    eventId: 'evt_' + '2'.repeat(26), eventType: 'transaction.completed', environment: 'sandbox', nowMs: NOW,
  });
  assert.equal(rSucc.dispatched, true);
  assert.equal(rSucc.dispatchStateUpdated, false);
});

test('QUEUE-T08 (ASYNC-T08): Recovery sweep interrupted mid-batch resumes safely without losing or duplicating events', async () => {
  const store = createInMemoryTransactionalStore();
  const ids = ['evt_' + 'a'.repeat(26), 'evt_' + 'b'.repeat(26), 'evt_' + 'c'.repeat(26)];
  await store.runTransaction(async (tx) => {
    for (const id of ids) {
      await tx.set(`${PREFIX}_webhook_inbox`, id, {
        eventId: id, eventType: 'transaction.completed', status: 'PENDING',
        dispatchStatus: DISPATCH_STATES.PENDING_DISPATCH, attempts: 0,
        fencingToken: 0, leaseId: null, leaseUntilMs: null, nextRetryAtMs: NOW,
      });
    }
  });

  const processed = [];
  const proc = async (id, leaseCtx) => store.runTransaction(async (tx) => {
    const cur = await tx.get(`${PREFIX}_webhook_inbox`, id);
    if (!cur || cur.status === 'PROCESSED') return { skipped: true };
    if (cur.leaseId !== leaseCtx.leaseId || cur.fencingToken !== leaseCtx.fencingToken) return { ok: false, fenced: true };
    processed.push(id);
    cur.status = 'PROCESSED';
    cur.leaseId = null;
    cur.leaseUntilMs = null;
    await tx.set(`${PREFIX}_webhook_inbox`, id, cur);
    return { ok: true };
  });

  // First sweep interrupted after 1 processed event
  const sweep1 = await runRecoverySweep({
    store, provider: {}, processInboxEvent: proc, collectionPrefix: PREFIX, nowMs: NOW, stopAfterProcessed: 1,
  });
  assert.equal(sweep1.interrupted, true);
  assert.equal(sweep1.inboxProcessed, 1);

  // Second sweep resumes and finishes the remaining 2 with ZERO duplicates
  const sweep2 = await runRecoverySweep({
    store, provider: {}, processInboxEvent: proc, collectionPrefix: PREFIX, nowMs: NOW + 1000,
  });
  assert.equal(sweep2.inboxProcessed, 2);
  assert.equal(processed.length, 3);
  assert.equal(new Set(processed).size, 3);
});

// ─── HF01-H: Real Financial Processing Through Queue Consumer ────────────────

test('FIN-T01: Real createBillingService().processInboxEvent fulfills payment & issues signed entitlement via handleBillingQueueBatch', async () => {
  const store = createInMemoryTransactionalStore();
  const orderId = 'ord_real_queue_1';
  const txId = 'txn_' + 'q'.repeat(26);
  const eventId = 'evt_' + 'q'.repeat(26);

  await store.runTransaction(async (tx) => {
    await tx.set(`${PREFIX}_orders`, orderId, {
      orderId,
      id: orderId,
      uid: 'u_real',
      institutionId: 'inst_real',
      planId: 1,
      tier: 1,
      maxRegisteredVoters: 1000,
      productId: 'pro_' + 'r'.repeat(26),
      environment: 'sandbox',
      expectedCountry: 'US',
      displayCurrency: 'USD',
      displayAmountMinor: '1000',
      paymentCurrency: 'USD',
      paymentAmountMinor: '1000',
      paddleTransactionId: txId,
      orderStatus: ORDER_STATES.CHECKOUT_READY,
      P_o: PAYMENT_STATES.UNPAID,
      A_o: ACCESS_STATES.NOT_ISSUED,
      createdAtMs: NOW,
    });
    await tx.set(`${PREFIX}_webhook_inbox`, eventId, {
      eventId,
      eventType: 'transaction.completed',
      occurredAt: new Date(NOW).toISOString(),
      rawPayload: JSON.stringify({ event_id: eventId, event_type: 'transaction.completed', data: { id: txId } }),
      status: 'PENDING',
      dispatchStatus: DISPATCH_STATES.DISPATCHED,
      attempts: 0,
      fencingToken: 0,
      leaseId: null,
      leaseUntilMs: null,
      nextRetryAtMs: NOW,
    });
  });

  const provider = {
    getTransaction: async () => ({
      id: txId,
      status: 'completed',
      currency_code: 'USD',
      collection_mode: 'automatic',
      updated_at: new Date(NOW + 1000).toISOString(),
      custom_data: { orderId, environment: 'sandbox' },
      address: { country_code: 'US' },
      items: [{
        quantity: 1,
        price: { product_id: 'pro_' + 'r'.repeat(26), unit_price: { amount: '1000', currency_code: 'USD' }, quantity: { minimum: 1, maximum: 1 } },
      }],
      details: {
        totals: { currency_code: 'USD', subtotal: '1000', tax: '0', discount: '0', total: '1000', grand_total: '1000', balance: '0', credit: '0' },
      },
    }),
    listAdjustments: async () => [],
  };

  const service = createBillingService({ store, provider, env: SANDBOX_ENV, clock: () => NOW + 2000 });
  let acked = 0;
  const batchRes = await handleBillingQueueBatch({
    batch: { messages: [{ body: { eventId, eventType: 'transaction.completed', environment: 'sandbox' }, ack: () => { acked += 1; } }] },
    store,
    processInboxEvent: service.processInboxEvent,
    collectionPrefix: PREFIX,
    expectedEnvironment: 'sandbox',
    nowMs: NOW + 2000,
  });

  assert.equal(batchRes.acked, 1);
  assert.equal(acked, 1);

  const inboxAfter = await store.get(`${PREFIX}_webhook_inbox`, eventId);
  assert.equal(inboxAfter.status, 'PROCESSED');
  const orderAfter = await store.get(`${PREFIX}_orders`, orderId);
  assert.ok(orderAfter.orderStatus === 'COMPLETED' || orderAfter.orderStatus === ORDER_STATES.COMPLETED || orderAfter.orderStatus === ORDER_STATES.PAYMENT_VERIFIED);
  assert.ok(orderAfter.P_o === 'COMPLETED' || orderAfter.P_o === PAYMENT_STATES.PAID);
  const entAfter = await store.get(`${PREFIX}_entitlements`, orderId);
  assert.ok(entAfter);
  assert.equal(entAfter.maxRegisteredVoters, 1000);
});
