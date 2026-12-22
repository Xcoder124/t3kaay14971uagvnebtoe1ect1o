// E-Boto PAY-ENG-FINAL-002-HF02 Integration & Lifecycle Qualification Suite
// Verifies RC3 fixes for RC2-001..RC2-012 across:
//   - LIFE-T01..T14: Full reservation -> mutation -> commit/release/reconcile lifecycle
//   - REC-T01..T12:  Bounded lease-fenced capacity reconciliation, expiration safety & dry-run migration
//   - AUTH-T01..T10: Fail-closed signing config, signature, environment & institution ownership
//   - IDEM-T01..T08: Canonical request fingerprints, conflict rejection & generation scoping
//   - MODE-T01..T08: Audit-mode isolation & explicit owner capacity-release policy checks

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESERVATION_STATES,
  bindEntitlementAtomic,
  checkElectionEntitlementGate,
  commitVoterCapacityAtomic,
  computeCanonicalRequestFingerprint,
  deriveVoterOperationId,
  detectCapacityDiscrepancies,
  evaluateCapacityPolicy,
  finalizeVoterCapacityLifecycle,
  getEntitlementSigningConfig,
  markReservationReconciliationRequired,
  reconcileCapacityReservations,
  releaseVoterCapacityAtomic,
  reserveVoterCapacityAtomic,
  signEntitlement,
} from '../src/lib/entitlement-guard.js';
import { runCapacityReconciliationSweep } from '../src/lib/billing-reconciliation.js';
import { billingCol } from '../src/lib/billing-env.js';
import { ACCESS_STATES } from '../src/lib/payment-state.js';

const PREFIX = 'billing_sandbox';
const SECRET = 'hf02_synthetic_signing_secret_32_bytes_min';
const KEY_MAP = { v1: SECRET, v2: 'hf02_synthetic_signing_secret_v2_32_bytes' };
const NOW = 1766400000000;

function createInMemoryStore() {
  const docs = new Map();
  const key = (col, id) => `${col}/${id}`;
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const api = {
    _docs: docs,
    async get(col, id) {
      return clone(docs.get(key(col, id)));
    },
    async set(col, id, data) {
      docs.set(key(col, id), clone(data));
    },
    async queryIndexed(col, { where = [], limit = 50 } = {}) {
      const out = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${col}/`)) continue;
        const ok = where.every(([field, op, val]) => {
          if (op === '==') return v?.[field] === val;
          if (op === '<=') return Number(v?.[field] ?? Infinity) <= Number(val);
          return false;
        });
        if (ok) out.push(clone(v));
        if (out.length >= limit) break;
      }
      return out;
    },
    async runTransaction(fn) {
      // Serialized optimistic simulation for deterministic offline tests
      const tx = {
        get: (col, id) => api.get(col, id),
        set: (col, id, data) => api.set(col, id, data),
      };
      return fn(tx);
    },
  };
  return api;
}

function makeEnv(overrides = {}) {
  return {
    BILLING_ENVIRONMENT: 'sandbox',
    BILLING_COLLECTION_PREFIX: PREFIX,
    BILLING_ENFORCEMENT_MODE: 'enforce',
    ENTITLEMENT_SIGNING_SECRET: SECRET,
    ...overrides,
  };
}

async function seedBoundEntitlement(store, {
  electionId = 'el_hf02_1',
  entitlementId = 'ent_hf02_1',
  uid = 'u_admin',
  institutionId = 'inst_alpha',
  maxRegisteredVoters = 5,
  environment = 'sandbox',
  sigKeyVersion = 'v1',
  sign = true,
  state = ACCESS_STATES.AVAILABLE,
} = {}) {
  const ent = {
    entitlementId,
    orderId: entitlementId,
    uid,
    institutionId,
    tier: 'STANDARD',
    maxRegisteredVoters,
    environment,
    sigKeyVersion,
    A_o: state,
    B_o: 'UNBOUND',
  };
  if (sign) {
    ent.signature = await signEntitlement(ent, KEY_MAP[sigKeyVersion] || SECRET, sigKeyVersion);
  }
  await store.set(billingCol(PREFIX, 'entitlements'), entitlementId, ent);
  const bind = await bindEntitlementAtomic({
    store,
    collectionPrefix: PREFIX,
    authUser: { uid, institutionId },
    entitlementId,
    electionId,
    signingSecret: SECRET,
    keyMap: KEY_MAP,
    requireSigningConfig: true,
    nowMs: NOW,
  });
  return { ent, bind };
}

test('AUTH-T03: enforce mode fails closed when signing configuration is missing', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store);

  const missingCfgEnv = makeEnv({ ENTITLEMENT_SIGNING_SECRET: '', ENTITLEMENT_SIGNING_KEYS_JSON: '' });
  assert.equal(getEntitlementSigningConfig(missingCfgEnv).configured, false);

  const gate = await checkElectionEntitlementGate(missingCfgEnv, store, {
    electionId: 'el_hf02_1',
    action: 'register_voter',
    additionalVoters: 1,
    idempotencyKey: 'op_nosig_cfg',
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' },
    nowMs: NOW,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.status, 403);
  assert.equal(gate.code, 'ENTITLEMENT_SIGNING_CONFIG_MISSING');

  // bindEntitlementAtomic also fails closed with requireSigningConfig=true
  const bindFail = await bindEntitlementAtomic({
    store,
    collectionPrefix: PREFIX,
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' },
    entitlementId: 'ent_hf02_1',
    electionId: 'el_hf02_1',
    requireSigningConfig: true,
  });
  assert.equal(bindFail.status, 403);
  assert.equal(bindFail.body.error, 'ENTITLEMENT_SIGNING_CONFIG_MISSING');
});

test('AUTH-T01/T02/T04/T05/T09: runtime gate enforces signature, environment, and institution ownership', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { institutionId: 'inst_alpha', electionId: 'el_auth' });

  // Missing institution context -> 403
  const noInst = await checkElectionEntitlementGate(makeEnv(), store, {
    electionId: 'el_auth',
    action: 'register_voter',
    additionalVoters: 1,
    idempotencyKey: 'op_no_inst',
    authUser: { uid: 'u_admin' },
    nowMs: NOW,
  });
  assert.equal(noInst.allowed, false);
  assert.equal(noInst.code, 'INSTITUTION_CONTEXT_REQUIRED');

  // Cross-institution -> 403
  const wrongInst = await checkElectionEntitlementGate(makeEnv(), store, {
    electionId: 'el_auth',
    action: 'register_voter',
    additionalVoters: 1,
    idempotencyKey: 'op_wrong_inst',
    authUser: { uid: 'u_admin', institutionId: 'inst_beta' },
    nowMs: NOW,
  });
  assert.equal(wrongInst.allowed, false);
  assert.equal(wrongInst.code, 'INSTITUTION_OWNERSHIP_MISMATCH');

  // Cross-environment entitlement -> 403
  const ent = await store.get(billingCol(PREFIX, 'entitlements'), 'ent_hf02_1');
  await store.set(billingCol(PREFIX, 'entitlements'), 'ent_hf02_1', { ...ent, environment: 'production' });
  const wrongEnv = await checkElectionEntitlementGate(makeEnv({ BILLING_ENVIRONMENT: 'sandbox' }), store, {
    electionId: 'el_auth',
    action: 'register_voter',
    additionalVoters: 1,
    idempotencyKey: 'op_wrong_env',
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' },
    nowMs: NOW,
  });
  assert.equal(wrongEnv.allowed, false);
  assert.equal(wrongEnv.code, 'ENTITLEMENT_ENVIRONMENT_MISMATCH');

  // Tampered signature -> 403
  await store.set(billingCol(PREFIX, 'entitlements'), 'ent_hf02_1', { ...ent, signature: '0'.repeat(64) });
  const badSig = await checkElectionEntitlementGate(makeEnv(), store, {
    electionId: 'el_auth',
    action: 'register_voter',
    additionalVoters: 1,
    idempotencyKey: 'op_bad_sig',
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' },
    nowMs: NOW,
  });
  assert.equal(badSig.allowed, false);
  assert.equal(badSig.code, 'ENTITLEMENT_INTEGRITY_INVALID');
});

test('LIFE-T01/T02/T06/T07: finalizeVoterCapacityLifecycle handles commit, release, partial, and unknown', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { electionId: 'el_life', maxRegisteredVoters: 10 });

  // 1. Confirmed success -> COMMITTED
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_life', entitlementId: 'ent_hf02_1', count: 3, idempotencyKey: 'op_ok', nowMs: NOW,
  });
  const finOk = await finalizeVoterCapacityLifecycle({
    store, collectionPrefix: PREFIX, electionId: 'el_life', idempotencyKey: 'op_ok',
    committedCount: 3, releasedCount: 0, unresolvedCount: 0,
    mutationEvidence: { route: 'admin_voters_add', status: 'COMMITTED', createdCount: 3 },
    nowMs: NOW + 100,
  });
  assert.equal(finOk.status, 200);
  assert.equal(finOk.body.state, RESERVATION_STATES.COMMITTED);
  assert.equal(finOk.body.consumedCapacity, 3);
  assert.equal(finOk.body.reservedCapacity, 0);

  // 2. Confirmed failure -> RELEASED
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_life', entitlementId: 'ent_hf02_1', count: 2, idempotencyKey: 'op_fail', nowMs: NOW,
  });
  const finFail = await finalizeVoterCapacityLifecycle({
    store, collectionPrefix: PREFIX, electionId: 'el_life', idempotencyKey: 'op_fail',
    confirmedFailed: true, reason: 'precondition_failed', nowMs: NOW + 100,
  });
  assert.equal(finFail.status, 200);
  assert.equal(finFail.body.state, RESERVATION_STATES.RELEASED);
  assert.equal(finFail.body.consumedCapacity, 3);
  assert.equal(finFail.body.reservedCapacity, 0);

  // 3. Partial bulk with unresolved slot -> RECONCILIATION_REQUIRED
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_life', entitlementId: 'ent_hf02_1', count: 4, idempotencyKey: 'op_partial', nowMs: NOW,
  });
  const finPartial = await finalizeVoterCapacityLifecycle({
    store, collectionPrefix: PREFIX, electionId: 'el_life', idempotencyKey: 'op_partial',
    committedCount: 2, releasedCount: 1, unresolvedCount: 1, nowMs: NOW + 100,
  });
  assert.equal(finPartial.body.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);
  assert.equal(finPartial.body.consumedCapacity, 5);
  assert.equal(finPartial.body.reservedCapacity, 1);
  assert.equal(finPartial.body.unresolvedCount, 1);

  // 4. Pure unknown -> retains full reserved qty
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_life', entitlementId: 'ent_hf02_1', count: 2, idempotencyKey: 'op_unk', nowMs: NOW,
  });
  const finUnk = await finalizeVoterCapacityLifecycle({
    store, collectionPrefix: PREFIX, electionId: 'el_life', idempotencyKey: 'op_unk',
    unresolvedCount: 2, reason: 'network_timeout', nowMs: NOW + 100,
  });
  assert.equal(finUnk.body.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);
  const counter = await store.get(billingCol(PREFIX, 'election_counts'), 'el_life');
  assert.equal(counter.consumedCapacity, 5);
  assert.equal(counter.reservedCapacity, 3);
});

test('REC-T01..T06/T10: runCapacityReconciliationSweep commits evidenced, releases failed, retains expired-without-evidence, fences stale workers', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { electionId: 'el_rec', maxRegisteredVoters: 10 });

  // Expired RESERVED with COMMITTED mutation evidence
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_rec', entitlementId: 'ent_hf02_1', count: 2, idempotencyKey: 'r_commit', leaseDurationMs: 1000, nowMs: NOW,
  });
  await store.set('mutation_evidence', 'el_rec_r_commit', { status: 'COMMITTED', createdCount: 2, updatedCount: 0, releasedCount: 0, route: 'admin_voters_add' });

  // Expired RESERVED with CONFIRMED FAILED evidence
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_rec', entitlementId: 'ent_hf02_1', count: 1, idempotencyKey: 'r_fail', leaseDurationMs: 1000, nowMs: NOW,
  });
  await store.set('mutation_evidence', 'el_rec_r_fail', { status: 'FAILED', confirmedFailed: true, createdCount: 0, releasedCount: 1, reason: 'aborted' });

  // Expired RESERVED with NO evidence -> MUST NOT release!
  await reserveVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_rec', entitlementId: 'ent_hf02_1', count: 3, idempotencyKey: 'r_ambig', leaseDurationMs: 1000, nowMs: NOW,
  });

  // Run sweep after lease expiry
  const sweep = await runCapacityReconciliationSweep({
    store,
    collectionPrefix: PREFIX,
    workerId: 'cron_w1',
    nowMs: NOW + 5000,
  });
  assert.equal(sweep.scanned, 3);
  assert.equal(sweep.committed, 1);
  assert.equal(sweep.released, 1);
  assert.equal(sweep.retainedAmbiguous, 1);

  const counter = await store.get(billingCol(PREFIX, 'election_counts'), 'el_rec');
  assert.equal(counter.consumedCapacity, 2);
  assert.equal(counter.reservedCapacity, 3); // r_ambig safely retained!

  const ambigRes = await store.get(billingCol(PREFIX, 'capacity_reservations'), 'el_rec_r_ambig');
  assert.equal(ambigRes.state, RESERVATION_STATES.RECONCILIATION_REQUIRED);

  // Stale worker generation rejected
  const stale = await commitVoterCapacityAtomic({
    store, collectionPrefix: PREFIX, electionId: 'el_rec', idempotencyKey: 'r_ambig',
    committedCount: 3, expectedReconGeneration: 0, nowMs: NOW + 6000,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'STALE_RECONCILIATION_GENERATION');

  // Dry-run discrepancy scanner reports balanced!
  const dryRun = await detectCapacityDiscrepancies({ store, collectionPrefix: PREFIX, electionId: 'el_rec' });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.balanced, true);
  assert.equal(dryRun.unresolvedReservations.length, 1);
});

test('IDEM-T02/T03/T07/T08: canonical request fingerprint rejects conflicting reuse and generation separates legitimate repeats', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { electionId: 'el_idem', maxRegisteredVoters: 10 });

  const fpA = await computeCanonicalRequestFingerprint({
    environment: 'sandbox', institutionId: 'inst_alpha', electionId: 'el_idem',
    route: 'admin_voters_add', grade: '10', section: 'A', names: ['Alice', 'Bob'], count: 2,
  });
  const fpB = await computeCanonicalRequestFingerprint({
    environment: 'sandbox', institutionId: 'inst_alpha', electionId: 'el_idem',
    route: 'admin_voters_add', grade: '10', section: 'A', names: ['Alice', 'Charlie'], count: 2,
  });
  assert.notEqual(fpA, fpB);

  const g1 = await checkElectionEntitlementGate(makeEnv(), store, {
    electionId: 'el_idem', action: 'register_voter', additionalVoters: 2,
    idempotencyKey: 'op_same_key', requestFingerprint: fpA,
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' }, nowMs: NOW,
  });
  assert.equal(g1.allowed, true);
  assert.equal(g1.mutated, true);

  // Conflicting payload with same key -> 409 IDEMPOTENCY_KEY_CONFLICT
  const conflict = await checkElectionEntitlementGate(makeEnv(), store, {
    electionId: 'el_idem', action: 'register_voter', additionalVoters: 2,
    idempotencyKey: 'op_same_key', requestFingerprint: fpB,
    authUser: { uid: 'u_admin', institutionId: 'inst_alpha' }, nowMs: NOW,
  });
  assert.equal(conflict.allowed, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'IDEMPOTENCY_KEY_CONFLICT');

  // Distinct generation yields distinct operation ID for legitimate repeat
  const idGen1 = await deriveVoterOperationId({ environment: 'sandbox', institutionId: 'inst_alpha', electionId: 'el_idem', grade: '10', section: 'A', names: ['Alice'], route: 'admin_voters_add', generation: 1 });
  const idGen2 = await deriveVoterOperationId({ environment: 'sandbox', institutionId: 'inst_alpha', electionId: 'el_idem', grade: '10', section: 'A', names: ['Alice'], route: 'admin_voters_add', generation: 2 });
  assert.notEqual(idGen1, idGen2);
});

test('MODE-T01/T06/T08: audit mode remains strictly non-mutating and missing delete policy blocks enforce mode', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { electionId: 'el_mode', maxRegisteredVoters: 5 });

  const auditGate = await checkElectionEntitlementGate(makeEnv({ BILLING_ENFORCEMENT_MODE: 'audit' }), store, {
    electionId: 'el_mode', action: 'register_voter', additionalVoters: 3,
    idempotencyKey: 'op_audit_only', authUser: { uid: 'u_admin', institutionId: 'inst_alpha' }, nowMs: NOW,
  });
  assert.equal(auditGate.allowed, true);
  assert.equal(auditGate.mutated, false);
  assert.equal(await store.get(billingCol(PREFIX, 'capacity_reservations'), 'el_mode_op_audit_only'), undefined);

  const missingPol = evaluateCapacityPolicy({ BILLING_ENFORCEMENT_MODE: 'enforce' });
  assert.equal(missingPol.configured, false);
  assert.equal(missingPol.allowed, false);
  assert.equal(missingPol.code, 'CAPACITY_RELEASE_POLICY_NOT_CONFIGURED');

  const noRel = evaluateCapacityPolicy({ BILLING_ENFORCEMENT_MODE: 'enforce', BILLING_CAPACITY_RELEASE_MODE: 'NO_RELEASE_ON_DELETE' });
  assert.equal(noRel.configured, true);
  assert.equal(noRel.allowed, true);
  assert.equal(noRel.releaseOnDelete, false);
});

test('REC-T12: detectCapacityDiscrepancies flags counter drift without mutating records', async () => {
  const store = createInMemoryStore();
  await seedBoundEntitlement(store, { electionId: 'el_drift', maxRegisteredVoters: 10 });
  await store.set(billingCol(PREFIX, 'election_counts'), 'el_drift', {
    electionId: 'el_drift', entitlementId: 'ent_hf02_1', consumedCapacity: 7, reservedCapacity: 2, registeredCount: 7,
  });
  const report = await detectCapacityDiscrepancies({ store, collectionPrefix: PREFIX, electionId: 'el_drift' });
  assert.equal(report.balanced, false);
  assert.equal(report.discrepancies.length, 2);
  // Counter untouched (dry-run)
  const after = await store.get(billingCol(PREFIX, 'election_counts'), 'el_drift');
  assert.equal(after.consumedCapacity, 7);
  assert.equal(after.reservedCapacity, 2);
});
