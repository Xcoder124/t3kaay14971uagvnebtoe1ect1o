// E-Boto Entitlement Authority & Transactional Capacity Gate (PAY-ENG-FINAL-002-HF02)
// Enforces:
//   - |Entitlements(order)| <= 1
//   - One entitlement -> at most one election
//   - One election -> at most one entitlement (via unique election_bindings/{electionId} doc)
//   - Strict institution ownership (missing institution context denied on institution-scoped entitlements)
//   - Fail-closed enforce-mode HMAC-SHA256 signature verification with key-version enforcement
//   - Full transactional capacity reservation lifecycle:
//       RESERVED -> COMMITTED | RELEASED | RECONCILIATION_REQUIRED
//     Invariants:
//       0 <= consumedCapacity
//       0 <= reservedCapacity
//       consumedCapacity + reservedCapacity <= purchasedCapacity
//   - Canonical request-fingerprint conflict detection & stable scoped operation identity
//   - Bounded, lease-fenced operational capacity reconciliation (never releases solely on expiry)
//   - Strict audit-mode isolation: BILLING_ENFORCEMENT_MODE = 'audit' NEVER mutates authoritative
//     entitlement bindings, election_counts, or capacity_reservations.

import { billingCol, validateEnvironmentTuple } from './billing-env.js';
import { ACCESS_STATES, canBindEntitlement } from './payment-state.js';

const textEncoder = new TextEncoder();

export const SUPPORTED_SIG_KEY_VERSIONS = Object.freeze(new Set(['v1', 'v2']));

export const SUPPORTED_CAPACITY_RELEASE_POLICIES = Object.freeze(new Set([
  'NO_RELEASE_ON_DELETE',
  'RELEASE_ON_CONFIRMED_DELETE',
]));

export const RESERVATION_STATES = Object.freeze({
  RESERVED: 'RESERVED',
  COMMITTED: 'COMMITTED',
  RELEASED: 'RELEASED',
  RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
});

function canonicalEntitlementPayload(ent) {
  return [
    ent.entitlementId || ent.orderId,
    ent.orderId,
    ent.uid,
    ent.institutionId || '',
    String(ent.tier ?? ent.planId ?? ''),
    String(ent.maxRegisteredVoters),
    ent.environment || 'sandbox',
    ent.sigKeyVersion || 'v1',
  ].join('|');
}

function makeOperationFingerprint({ electionId, entitlementId, count, operation = 'register_voter', requestFingerprint = null }) {
  if (requestFingerprint && typeof requestFingerprint === 'string' && requestFingerprint.trim()) {
    return `${electionId}|${entitlementId}|${Number(count)}|${operation}|${requestFingerprint.trim()}`;
  }
  return `${electionId}|${entitlementId}|${Number(count)}|${operation}`;
}

function normalizeCounter(counter, electionId, entitlementId) {
  const consumed = Number.isFinite(Number(counter?.consumedCapacity))
    ? Number(counter.consumedCapacity)
    : Number(counter?.registeredCount || 0);
  const reserved = Number.isFinite(Number(counter?.reservedCapacity))
    ? Number(counter.reservedCapacity)
    : 0;
  return {
    electionId,
    entitlementId: counter?.entitlementId || entitlementId,
    consumedCapacity: Math.max(0, consumed),
    reservedCapacity: Math.max(0, reserved),
    // Keep legacy registeredCount synchronized strictly with CONFIRMED consumption
    registeredCount: Math.max(0, consumed),
    updatedAt: counter?.updatedAt || null,
  };
}

function sanitizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const out = {};
  if (evidence.status) out.status = String(evidence.status).slice(0, 40);
  if (evidence.route) out.route = String(evidence.route).slice(0, 64);
  if (evidence.evidenceDocId) out.evidenceDocId = String(evidence.evidenceDocId).slice(0, 128);
  if (Number.isFinite(Number(evidence.createdCount))) out.createdCount = Number(evidence.createdCount);
  if (Number.isFinite(Number(evidence.updatedCount))) out.updatedCount = Number(evidence.updatedCount);
  if (Number.isFinite(Number(evidence.existingCount))) out.existingCount = Number(evidence.existingCount);
  if (Number.isFinite(Number(evidence.failedCount))) out.failedCount = Number(evidence.failedCount);
  if (Number.isFinite(Number(evidence.unresolvedCount))) out.unresolvedCount = Number(evidence.unresolvedCount);
  if (evidence.commitTime) out.commitTime = String(evidence.commitTime).slice(0, 64);
  if (evidence.reason) out.reason = String(evidence.reason).slice(0, 120);
  return out;
}

/**
 * Resolve signing secret & optional multi-version key map from Worker env.
 */
export function getEntitlementSigningConfig(env = {}) {
  const signingSecret = env?.ENTITLEMENT_SIGNING_SECRET ? String(env.ENTITLEMENT_SIGNING_SECRET) : null;
  let keyMap = null;
  if (env?.ENTITLEMENT_SIGNING_KEYS_JSON) {
    try {
      const parsed = JSON.parse(String(env.ENTITLEMENT_SIGNING_KEYS_JSON));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) keyMap = parsed;
    } catch {
      keyMap = null;
    }
  } else if (env?.ENTITLEMENT_SIGNING_KEY_MAP && typeof env.ENTITLEMENT_SIGNING_KEY_MAP === 'object') {
    keyMap = env.ENTITLEMENT_SIGNING_KEY_MAP;
  }
  const hasKeyMapEntries = Boolean(keyMap && Object.values(keyMap).some((v) => typeof v === 'string' && v.length > 0));
  return {
    signingSecret,
    keyMap: hasKeyMapEntries ? keyMap : null,
    configured: Boolean(signingSecret || hasKeyMapEntries),
  };
}

/**
 * Evaluate owner-controlled capacity release policy explicitly without inventing defaults.
 */
export function evaluateCapacityPolicy(env = {}) {
  const mode = String(env?.BILLING_ENFORCEMENT_MODE || 'audit').toLowerCase();
  const rawPolicy = String(env?.BILLING_CAPACITY_RELEASE_MODE || '').trim().toUpperCase();
  if (!rawPolicy) {
    return {
      configured: false,
      policy: null,
      releaseOnDelete: false,
      allowed: mode !== 'enforce',
      code: 'CAPACITY_RELEASE_POLICY_NOT_CONFIGURED',
    };
  }
  if (!SUPPORTED_CAPACITY_RELEASE_POLICIES.has(rawPolicy)) {
    return {
      configured: false,
      policy: rawPolicy,
      releaseOnDelete: false,
      allowed: false,
      code: 'UNSUPPORTED_CAPACITY_RELEASE_POLICY',
    };
  }
  return {
    configured: true,
    policy: rawPolicy,
    releaseOnDelete: rawPolicy === 'RELEASE_ON_CONFIRMED_DELETE',
    allowed: true,
    code: null,
  };
}

export async function signEntitlement(ent, secret, keyVersion = 'v1') {
  if (!secret) return null;
  if (!SUPPORTED_SIG_KEY_VERSIONS.has(String(keyVersion))) {
    throw new Error('UNSUPPORTED_ENTITLEMENT_KEY_VERSION');
  }
  const payload = canonicalEntitlementPayload({ ...ent, sigKeyVersion: keyVersion });
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(payload));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify HMAC-SHA256 entitlement signature.
 * When `requireSignature` is true, missing/empty signatures, missing signing keys,
 * and unknown/unsupported key versions are strictly REJECTED.
 */
export async function verifyEntitlementSignature(
  ent,
  secret,
  { requireSignature = false, keyMap = null, allowLegacyUnsigned = false } = {}
) {
  const sig = typeof ent?.signature === 'string' ? ent.signature.trim() : '';
  const keyVersion = String(ent?.sigKeyVersion || 'v1');

  if (!SUPPORTED_SIG_KEY_VERSIONS.has(keyVersion)) {
    return { ok: false, checked: true, reason: 'unsupported_key_version' };
  }

  const effectiveSecret = (keyMap && typeof keyMap === 'object' ? keyMap[keyVersion] : null) ?? secret;
  if (!effectiveSecret) {
    if (requireSignature) return { ok: false, checked: true, reason: 'unknown_key_version' };
    return { ok: true, checked: false };
  }

  if (!sig) {
    if (requireSignature && !allowLegacyUnsigned) {
      return { ok: false, checked: true, reason: 'signature_missing' };
    }
    return { ok: true, checked: false, legacyUnsigned: allowLegacyUnsigned && !sig };
  }

  const expected = await signEntitlement(ent, effectiveSecret, keyVersion);
  if (!expected || expected.length !== sig.length) {
    return { ok: false, checked: true, reason: 'signature_mismatch' };
  }
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  }
  return mismatch === 0
    ? { ok: true, checked: true }
    : { ok: false, checked: true, reason: 'signature_mismatch' };
}

/**
 * Atomically binds an entitlement to an election.
 * Enforces:
 *   1. Authenticated user context.
 *   2. Fail-closed signing configuration when `requireSigningConfig` is true.
 *   3. Mandatory signature check whenever signingSecret/keyMap/requireSigningConfig is active.
 *   4. Strict institution ownership match (missing authUser.institutionId denied if ent is institution-scoped).
 *   5. One entitlement authorizes at most one election; one election consumes at most one entitlement.
 */
export async function bindEntitlementAtomic({
  store,
  collectionPrefix,
  authUser,
  entitlementId,
  electionId,
  nowMs = Date.now(),
  signingSecret = null,
  keyMap = null,
  requireSigningConfig = false,
  allowLegacyUnsigned = false,
}) {
  if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
  if (!entitlementId || !electionId) return { status: 400, body: { error: 'INVALID_BIND_REQUEST' } };

  const hasSigningConfig = Boolean(signingSecret || (keyMap && Object.values(keyMap).some(Boolean)));
  if (requireSigningConfig && !hasSigningConfig) {
    return { status: 403, body: { error: 'ENTITLEMENT_SIGNING_CONFIG_MISSING' } };
  }

  const col = (n) => billingCol(collectionPrefix, n);

  return store.runTransaction(async (tx) => {
    const ent = await tx.get(col('entitlements'), entitlementId);
    if (!ent) return { status: 404, body: { error: 'ENTITLEMENT_NOT_FOUND' } };
    if (ent.uid !== authUser.uid) return { status: 403, body: { error: 'FORBIDDEN' } };

    // Enforce signature presence & validity whenever signing is configured or required
    if (hasSigningConfig || requireSigningConfig) {
      const sigCheck = await verifyEntitlementSignature(ent, signingSecret, {
        requireSignature: true,
        keyMap,
        allowLegacyUnsigned,
      });
      if (!sigCheck.ok) {
        return { status: 403, body: { error: 'ENTITLEMENT_INTEGRITY_INVALID', reason: sigCheck.reason } };
      }
    }

    // Never skip ownership comparison when institutionId is missing on authUser
    if (ent.institutionId) {
      if (!authUser.institutionId) {
        return { status: 403, body: { error: 'INSTITUTION_CONTEXT_REQUIRED' } };
      }
      if (ent.institutionId !== authUser.institutionId) {
        return { status: 403, body: { error: 'INSTITUTION_OWNERSHIP_MISMATCH' } };
      }
    }

    const existingBinding = await tx.get(col('election_bindings'), electionId);
    if (existingBinding && existingBinding.entitlementId !== entitlementId) {
      return { status: 409, body: { error: 'ELECTION_ALREADY_BOUND_TO_OTHER_ENTITLEMENT' } };
    }

    const guard = canBindEntitlement(ent, electionId);
    if (!guard.ok) return { status: 409, body: { error: guard.reason } };
    if (guard.idempotent) {
      return { status: 200, body: { entitlement: ent, idempotentReplay: true } };
    }

    const nowIso = new Date(nowMs).toISOString();
    ent.A_o = ACCESS_STATES.BOUND;
    ent.B_o = 'BOUND';
    ent.boundElectionId = electionId;
    ent.boundAt = nowIso;
    ent.updatedAt = nowIso;

    const existingCount = await tx.get(col('election_counts'), electionId);
    await tx.set(col('entitlements'), entitlementId, ent);
    await tx.set(col('election_bindings'), electionId, {
      electionId,
      entitlementId,
      orderId: ent.orderId,
      uid: ent.uid,
      institutionId: ent.institutionId || null,
      maxRegisteredVoters: ent.maxRegisteredVoters,
      boundAt: nowIso,
    });
    if (!existingCount) {
      await tx.set(col('election_counts'), electionId, {
        electionId,
        entitlementId,
        consumedCapacity: 0,
        reservedCapacity: 0,
        registeredCount: 0,
        updatedAt: nowIso,
      });
    }
    return { status: 200, body: { entitlement: ent, idempotentReplay: false } };
  });
}

/**
 * Step 1 of the transactional capacity lifecycle: RESERVE capacity.
 * - Requires a stable `idempotencyKey`.
 * - Rejects conflicting reuse of an `idempotencyKey` with a different fingerprint.
 * - Increments `reservedCapacity` ONLY — NEVER `registeredCount` / `consumedCapacity`.
 * - Revalidates entitlement access state, environment, and institution ownership inside the transaction (TOCTOU).
 */
export async function reserveVoterCapacityAtomic({
  store,
  collectionPrefix,
  electionId,
  entitlementId,
  count = 1,
  idempotencyKey,
  operation = 'register_voter',
  requestFingerprint = null,
  expectedEnvironment = null,
  institutionId = null,
  leaseDurationMs = 5 * 60 * 1000,
  nowMs = Date.now(),
}) {
  const opKey = String(idempotencyKey || '').trim();
  if (!opKey) {
    return { status: 400, body: { error: 'OPERATION_ID_REQUIRED' } };
  }
  const qty = Number(count);
  if (!Number.isInteger(qty) || qty <= 0) {
    return { status: 400, body: { error: 'INVALID_CAPACITY_COUNT' } };
  }

  const col = (n) => billingCol(collectionPrefix, n);
  const resDocId = `${electionId}_${opKey}`;

  return store.runTransaction(async (tx) => {
    const binding = await tx.get(col('election_bindings'), electionId);
    const effectiveEntId = entitlementId || binding?.entitlementId;
    if (!effectiveEntId) {
      return { status: 403, body: { error: 'ELECTION_ENTITLEMENT_REQUIRED' } };
    }
    if (binding && binding.entitlementId !== effectiveEntId) {
      return { status: 403, body: { error: 'ENTITLEMENT_MISMATCH' } };
    }

    const fingerprint = makeOperationFingerprint({
      electionId,
      entitlementId: effectiveEntId,
      count: qty,
      operation,
      requestFingerprint,
    });
    const seen = await tx.get(col('capacity_reservations'), resDocId);
    if (seen) {
      if (seen.fingerprint && seen.fingerprint !== fingerprint) {
        return { status: 409, body: { error: 'IDEMPOTENCY_KEY_CONFLICT' } };
      }
      return {
        status: 200,
        body: {
          idempotentReplay: true,
          reservationId: resDocId,
          idempotencyKey: opKey,
          entitlementId: seen.entitlementId,
          fingerprint: seen.fingerprint,
          state: seen.state,
          requestedCount: seen.requestedCount ?? qty,
          committedCount: seen.committedCount ?? 0,
          releasedCount: seen.releasedCount ?? 0,
          unresolvedCount: seen.unresolvedCount ?? 0,
          consumedCapacity: seen.consumedAfter ?? seen.registeredCountAfter ?? 0,
          reservedCapacity: seen.reservedAfter ?? 0,
          registeredCount: seen.consumedAfter ?? seen.registeredCountAfter ?? 0,
          remaining: seen.remainingAfter,
        },
      };
    }

    const ent = await tx.get(col('entitlements'), effectiveEntId);
    if (!ent || ent.boundElectionId !== electionId) {
      return { status: 403, body: { error: 'ENTITLEMENT_MISMATCH' } };
    }
    if (expectedEnvironment && ent.environment && ent.environment !== expectedEnvironment) {
      return { status: 403, body: { error: 'ENTITLEMENT_ENVIRONMENT_MISMATCH' } };
    }
    if (ent.institutionId && institutionId && ent.institutionId !== institutionId) {
      return { status: 403, body: { error: 'INSTITUTION_OWNERSHIP_MISMATCH' } };
    }
    if (ent.A_o !== ACCESS_STATES.BOUND && ent.A_o !== ACCESS_STATES.AVAILABLE) {
      return { status: 409, body: { error: `entitlement_access_not_active:${ent.A_o}` } };
    }

    const maxCap = Number(ent.maxRegisteredVoters);
    if (!Number.isFinite(maxCap) || maxCap < 0) {
      return { status: 409, body: { error: 'INVALID_PURCHASED_CAPACITY' } };
    }

    const counter = normalizeCounter(await tx.get(col('election_counts'), electionId), electionId, effectiveEntId);
    const nextReserved = counter.reservedCapacity + qty;
    if (counter.consumedCapacity + nextReserved > maxCap) {
      return {
        status: 409,
        body: {
          error: 'voter_capacity_exceeded',
          details: {
            purchasedCapacity: maxCap,
            consumedCapacity: counter.consumedCapacity,
            reservedCapacity: counter.reservedCapacity,
            requested: qty,
            remaining: Math.max(0, maxCap - counter.consumedCapacity - counter.reservedCapacity),
          },
        },
      };
    }

    const remaining = maxCap - counter.consumedCapacity - nextReserved;
    counter.reservedCapacity = nextReserved;
    counter.updatedAt = new Date(nowMs).toISOString();
    await tx.set(col('election_counts'), electionId, counter);

    const reservation = {
      reservationId: resDocId,
      electionId,
      entitlementId: effectiveEntId,
      institutionId: ent.institutionId || institutionId || null,
      environment: ent.environment || expectedEnvironment || null,
      idempotencyKey: opKey,
      operation,
      fingerprint,
      requestFingerprint: requestFingerprint || null,
      requestedCount: qty,
      committedCount: 0,
      releasedCount: 0,
      unresolvedCount: qty,
      state: RESERVATION_STATES.RESERVED,
      consumedAfter: counter.consumedCapacity,
      reservedAfter: counter.reservedCapacity,
      remainingAfter: remaining,
      reconGeneration: 0,
      reconAttempts: 0,
      nextRetryAtMs: nowMs + leaseDurationMs,
      reconLeaseOwner: null,
      reconLeaseExpiresAtMs: 0,
      expiresAtMs: nowMs + leaseDurationMs,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    await tx.set(col('capacity_reservations'), resDocId, reservation);

    return {
      status: 200,
      body: {
        idempotentReplay: false,
        reservationId: resDocId,
        idempotencyKey: opKey,
        entitlementId: effectiveEntId,
        fingerprint,
        state: RESERVATION_STATES.RESERVED,
        requestedCount: qty,
        consumedCapacity: counter.consumedCapacity,
        reservedCapacity: counter.reservedCapacity,
        registeredCount: counter.registeredCount,
        remaining,
      },
    };
  });
}

/**
 * Step 2a: COMMIT capacity after confirmed registration success.
 * Supports partial bulk outcomes: `committedCount` moves to `consumedCapacity`,
 * and `releasedCount` (explicitly confirmed unnecessary/failed) frees `reservedCapacity`.
 * Any remaining difference stays in `RECONCILIATION_REQUIRED` until resolved.
 */
export async function commitVoterCapacityAtomic({
  store,
  collectionPrefix,
  electionId,
  idempotencyKey,
  committedCount = null,
  releasedCount = 0,
  mutationEvidence = null,
  expectedReconGeneration = null,
  nowMs = Date.now(),
}) {
  const opKey = String(idempotencyKey || '').trim();
  if (!opKey) return { status: 400, body: { error: 'OPERATION_ID_REQUIRED' } };
  const col = (n) => billingCol(collectionPrefix, n);
  const resDocId = `${electionId}_${opKey}`;

  return store.runTransaction(async (tx) => {
    const res = await tx.get(col('capacity_reservations'), resDocId);
    if (!res) return { status: 404, body: { error: 'RESERVATION_NOT_FOUND' } };
    if (res.state === RESERVATION_STATES.COMMITTED) {
      return { status: 200, body: { idempotentReplay: true, state: res.state, reservation: res } };
    }
    if (res.state === RESERVATION_STATES.RELEASED) {
      return { status: 409, body: { error: 'CANNOT_COMMIT_RELEASED_RESERVATION' } };
    }
    if (expectedReconGeneration !== null && Number(res.reconGeneration || 0) !== Number(expectedReconGeneration)) {
      return { status: 409, body: { error: 'STALE_RECONCILIATION_GENERATION' } };
    }

    const reqQty = Number(res.requestedCount || 0);
    const toCommit = committedCount === null ? reqQty : Number(committedCount);
    const toRelease = Number(releasedCount || 0);
    if (!Number.isInteger(toCommit) || toCommit < 0 || !Number.isInteger(toRelease) || toRelease < 0 || toCommit + toRelease > reqQty) {
      return { status: 400, body: { error: 'INVALID_COMMIT_COUNTS' } };
    }

    const prevCommitted = Number(res.committedCount || 0);
    const prevReleased = Number(res.releasedCount || 0);
    const deltaCommit = Math.max(0, toCommit - prevCommitted);
    const deltaRelease = Math.max(0, toRelease - prevReleased);

    const unresolved = reqQty - toCommit - toRelease;
    const counter = normalizeCounter(await tx.get(col('election_counts'), electionId), electionId, res.entitlementId);
    const decReserved = deltaCommit + deltaRelease;
    counter.reservedCapacity = Math.max(0, counter.reservedCapacity - decReserved);
    counter.consumedCapacity = counter.consumedCapacity + deltaCommit;
    counter.registeredCount = counter.consumedCapacity;
    counter.updatedAt = new Date(nowMs).toISOString();

    res.committedCount = Math.max(prevCommitted, toCommit);
    res.releasedCount = Math.max(prevReleased, toRelease);
    res.unresolvedCount = Math.max(0, reqQty - res.committedCount - res.releasedCount);
    res.state = res.unresolvedCount > 0 ? RESERVATION_STATES.RECONCILIATION_REQUIRED : RESERVATION_STATES.COMMITTED;
    res.consumedAfter = counter.consumedCapacity;
    res.reservedAfter = counter.reservedCapacity;
    const cleanEvidence = sanitizeEvidence(mutationEvidence);
    if (cleanEvidence) res.mutationEvidence = { ...(res.mutationEvidence || {}), ...cleanEvidence };
    res.reconLeaseOwner = null;
    res.reconLeaseExpiresAtMs = 0;
    res.updatedAtMs = nowMs;

    await tx.set(col('election_counts'), electionId, counter);
    await tx.set(col('capacity_reservations'), resDocId, res);

    return {
      status: 200,
      body: {
        idempotentReplay: false,
        state: res.state,
        consumedCapacity: counter.consumedCapacity,
        reservedCapacity: counter.reservedCapacity,
        registeredCount: counter.registeredCount,
        committedCount: res.committedCount,
        releasedCount: res.releasedCount,
        unresolvedCount: res.unresolvedCount,
      },
    };
  });
}

/**
 * Step 2b: RELEASE capacity strictly after CONFIRMED failure.
 * Ambiguous/expired reservations MUST NOT be released via this path without `confirmedFailed: true`.
 */
export async function releaseVoterCapacityAtomic({
  store,
  collectionPrefix,
  electionId,
  idempotencyKey,
  confirmedFailed = false,
  reason = 'registration_failed',
  mutationEvidence = null,
  expectedReconGeneration = null,
  nowMs = Date.now(),
}) {
  const opKey = String(idempotencyKey || '').trim();
  if (!opKey) return { status: 400, body: { error: 'OPERATION_ID_REQUIRED' } };
  if (confirmedFailed !== true) {
    return { status: 409, body: { error: 'AMBIGUOUS_OUTCOME_REQUIRES_RECONCILIATION' } };
  }
  const col = (n) => billingCol(collectionPrefix, n);
  const resDocId = `${electionId}_${opKey}`;

  return store.runTransaction(async (tx) => {
    const res = await tx.get(col('capacity_reservations'), resDocId);
    if (!res) return { status: 404, body: { error: 'RESERVATION_NOT_FOUND' } };
    if (res.state === RESERVATION_STATES.RELEASED) {
      return { status: 200, body: { idempotentReplay: true, state: res.state, reservation: res } };
    }
    if (res.state === RESERVATION_STATES.COMMITTED) {
      return { status: 409, body: { error: 'CANNOT_RELEASE_COMMITTED_RESERVATION' } };
    }
    if (expectedReconGeneration !== null && Number(res.reconGeneration || 0) !== Number(expectedReconGeneration)) {
      return { status: 409, body: { error: 'STALE_RECONCILIATION_GENERATION' } };
    }

    const releaseQty = Math.max(0, Number(res.requestedCount || 0) - Number(res.committedCount || 0) - Number(res.releasedCount || 0));
    const counter = normalizeCounter(await tx.get(col('election_counts'), electionId), electionId, res.entitlementId);
    counter.reservedCapacity = Math.max(0, counter.reservedCapacity - releaseQty);
    counter.updatedAt = new Date(nowMs).toISOString();

    res.releasedCount = Number(res.releasedCount || 0) + releaseQty;
    res.unresolvedCount = 0;
    res.state = RESERVATION_STATES.RELEASED;
    res.releaseReason = String(reason).slice(0, 120);
    res.consumedAfter = counter.consumedCapacity;
    res.reservedAfter = counter.reservedCapacity;
    const cleanEvidence = sanitizeEvidence(mutationEvidence);
    if (cleanEvidence) res.mutationEvidence = { ...(res.mutationEvidence || {}), ...cleanEvidence };
    res.reconLeaseOwner = null;
    res.reconLeaseExpiresAtMs = 0;
    res.updatedAtMs = nowMs;

    await tx.set(col('election_counts'), electionId, counter);
    await tx.set(col('capacity_reservations'), resDocId, res);

    return {
      status: 200,
      body: {
        idempotentReplay: false,
        state: res.state,
        consumedCapacity: counter.consumedCapacity,
        reservedCapacity: counter.reservedCapacity,
        registeredCount: counter.registeredCount,
        releasedCount: res.releasedCount,
        unresolvedCount: 0,
      },
    };
  });
}

/**
 * Mark an ambiguous or expired reservation as RECONCILIATION_REQUIRED without
 * prematurely releasing its capacity.
 */
export async function markReservationReconciliationRequired({
  store,
  collectionPrefix,
  electionId,
  idempotencyKey,
  reason = 'outcome_unknown',
  mutationEvidence = null,
  nowMs = Date.now(),
}) {
  const opKey = String(idempotencyKey || '').trim();
  if (!opKey) return { status: 400, body: { error: 'OPERATION_ID_REQUIRED' } };
  const col = (n) => billingCol(collectionPrefix, n);
  const resDocId = `${electionId}_${opKey}`;

  return store.runTransaction(async (tx) => {
    const res = await tx.get(col('capacity_reservations'), resDocId);
    if (!res) return { status: 404, body: { error: 'RESERVATION_NOT_FOUND' } };
    if (res.state === RESERVATION_STATES.COMMITTED || res.state === RESERVATION_STATES.RELEASED) {
      return { status: 200, body: { skipped: true, state: res.state } };
    }
    const attempts = Number(res.reconAttempts || 0) + 1;
    const backoffMs = Math.min(15 * 60 * 1000, 30 * 1000 * Math.pow(2, Math.min(attempts - 1, 6)));
    res.state = RESERVATION_STATES.RECONCILIATION_REQUIRED;
    res.reconAttempts = attempts;
    res.nextRetryAtMs = nowMs + backoffMs;
    res.reconciliationReason = String(reason).slice(0, 120);
    const cleanEvidence = sanitizeEvidence(mutationEvidence);
    if (cleanEvidence) res.mutationEvidence = { ...(res.mutationEvidence || {}), ...cleanEvidence };
    res.reconLeaseOwner = null;
    res.reconLeaseExpiresAtMs = 0;
    res.updatedAtMs = nowMs;
    await tx.set(col('capacity_reservations'), resDocId, res);
    return { status: 200, body: { state: res.state, reservationId: resDocId } };
  });
}

/**
 * Single orchestrator for finalizing a reservation after voter mutation executes.
 */
export async function finalizeVoterCapacityLifecycle({
  store,
  collectionPrefix,
  electionId,
  idempotencyKey,
  committedCount = 0,
  releasedCount = 0,
  unresolvedCount = 0,
  confirmedFailed = false,
  reason = 'registration_finalized',
  mutationEvidence = null,
  nowMs = Date.now(),
}) {
  if (confirmedFailed && committedCount === 0 && unresolvedCount === 0) {
    return releaseVoterCapacityAtomic({
      store,
      collectionPrefix,
      electionId,
      idempotencyKey,
      confirmedFailed: true,
      reason,
      mutationEvidence,
      nowMs,
    });
  }
  if (committedCount === 0 && releasedCount === 0 && unresolvedCount > 0) {
    return markReservationReconciliationRequired({
      store,
      collectionPrefix,
      electionId,
      idempotencyKey,
      reason,
      mutationEvidence,
      nowMs,
    });
  }
  return commitVoterCapacityAtomic({
    store,
    collectionPrefix,
    electionId,
    idempotencyKey,
    committedCount,
    releasedCount,
    mutationEvidence,
    nowMs,
  });
}

/**
 * Bounded, lease-fenced operational reconciliation for unresolved capacity reservations.
 * Expiration alone NEVER releases capacity — authoritative mutation evidence is required.
 */
export async function reconcileCapacityReservations({
  store,
  collectionPrefix,
  resolveMutationEvidence = async () => ({ status: 'UNKNOWN' }),
  workerId = `recon_${Date.now()}`,
  leaseDurationMs = 60 * 1000,
  maxItems = 50,
  nowMs = Date.now(),
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  const report = {
    scanned: 0,
    committed: 0,
    released: 0,
    partial: 0,
    retainedAmbiguous: 0,
    leaseSkipped: 0,
    errors: 0,
    complete: true,
  };

  if (typeof store?.queryIndexed !== 'function') {
    return { ...report, skipped: true, reason: 'store_query_unavailable' };
  }

  const perStateLimit = Math.max(1, Math.ceil(maxItems / 2));
  const unavailable = () => { report.errors++; report.complete = false; return []; };
  const [pendingRecon, activeReserved] = await Promise.all([
    store.queryIndexed(col('capacity_reservations'), {
      where: [
        ['state', '==', RESERVATION_STATES.RECONCILIATION_REQUIRED],
        ['nextRetryAtMs', '<=', nowMs],
      ],
      orderBy: [['nextRetryAtMs', 'asc']],
      limit: perStateLimit,
    }).catch(unavailable),
    store.queryIndexed(col('capacity_reservations'), {
      where: [
        ['state', '==', RESERVATION_STATES.RESERVED],
        ['expiresAtMs', '<=', nowMs],
      ],
      orderBy: [['expiresAtMs', 'asc']],
      limit: perStateLimit,
    }).catch(unavailable),
  ]);

  const seenIds = new Set();
  const candidates = [];
  for (const doc of [...(pendingRecon || []), ...(activeReserved || [])]) {
    const id = doc.reservationId || doc.id || `${doc.electionId}_${doc.idempotencyKey}`;
    if (!id || seenIds.has(id)) continue;
    // Due-only filtering: skip active unexpired reservations and records awaiting retry backoff
    if (doc.state === RESERVATION_STATES.RESERVED && Number(doc.expiresAtMs || 0) > nowMs) continue;
    if (doc.state === RESERVATION_STATES.RECONCILIATION_REQUIRED && Number(doc.nextRetryAtMs || 0) > nowMs) continue;
    seenIds.add(id);
    candidates.push({ ...doc, _docId: id });
  }

  // Fair scheduling: process oldest due items first so repeatedly failing items cannot starve others
  candidates.sort((a, b) => Number(a.nextRetryAtMs || a.updatedAtMs || 0) - Number(b.nextRetryAtMs || b.updatedAtMs || 0));
  if (candidates.length >= maxItems || pendingRecon.length >= perStateLimit || activeReserved.length >= perStateLimit) report.complete = false;

  for (const candidate of candidates.slice(0, maxItems)) {
    report.scanned++;
    const resDocId = candidate._docId;

    // Acquire fencing lease atomically
    const lease = await store.runTransaction(async (tx) => {
      const current = await tx.get(col('capacity_reservations'), resDocId);
      if (!current) return { acquired: false, reason: 'missing' };
      if (current.state === RESERVATION_STATES.COMMITTED || current.state === RESERVATION_STATES.RELEASED) {
        return { acquired: false, reason: 'already_final' };
      }
      if (current.reconLeaseOwner && current.reconLeaseOwner !== workerId && Number(current.reconLeaseExpiresAtMs || 0) > nowMs) {
        return { acquired: false, reason: 'active_lease' };
      }
      const nextGen = Number(current.reconGeneration || 0) + 1;
      current.reconGeneration = nextGen;
      current.reconLeaseOwner = workerId;
      current.reconLeaseExpiresAtMs = nowMs + leaseDurationMs;
      current.updatedAtMs = nowMs;
      await tx.set(col('capacity_reservations'), resDocId, current);
      return { acquired: true, generation: nextGen, reservation: current };
    }).catch(() => ({ acquired: false, reason: 'lease_error' }));

    if (!lease.acquired) {
      if (lease.reason === 'active_lease') report.leaseSkipped++;
      else if (lease.reason === 'lease_error') report.errors++;
      continue;
    }

    try {
      const evidence = await resolveMutationEvidence(lease.reservation);
      const reqQty = Number(lease.reservation.requestedCount || 0);
      const status = String(evidence?.status || 'UNKNOWN').toUpperCase();

      if (status === 'COMMITTED') {
        const committedQty = Number.isInteger(evidence?.committedCount) ? evidence.committedCount : reqQty;
        const releasedQty = Number.isInteger(evidence?.releasedCount) ? evidence.releasedCount : Math.max(0, reqQty - committedQty);
        const r = await commitVoterCapacityAtomic({
          store,
          collectionPrefix,
          electionId: lease.reservation.electionId,
          idempotencyKey: lease.reservation.idempotencyKey,
          committedCount: committedQty,
          releasedCount: releasedQty,
          mutationEvidence: evidence,
          expectedReconGeneration: lease.generation,
          nowMs,
        });
        if (r.status === 200) report.committed++;
        else report.errors++;
      } else if (status === 'FAILED' && evidence?.confirmedFailed === true) {
        const r = await releaseVoterCapacityAtomic({
          store,
          collectionPrefix,
          electionId: lease.reservation.electionId,
          idempotencyKey: lease.reservation.idempotencyKey,
          confirmedFailed: true,
          reason: evidence?.reason || 'reconciled_confirmed_failure',
          mutationEvidence: evidence,
          expectedReconGeneration: lease.generation,
          nowMs,
        });
        if (r.status === 200) report.released++;
        else report.errors++;
      } else if (status === 'PARTIAL') {
        const committedQty = Math.max(0, Number(evidence?.committedCount || 0));
        const releasedQty = Math.max(0, Number(evidence?.releasedCount || 0));
        const r = await commitVoterCapacityAtomic({
          store,
          collectionPrefix,
          electionId: lease.reservation.electionId,
          idempotencyKey: lease.reservation.idempotencyKey,
          committedCount: committedQty,
          releasedCount: releasedQty,
          mutationEvidence: evidence,
          expectedReconGeneration: lease.generation,
          nowMs,
        });
        if (r.status === 200) {
          if (r.body?.unresolvedCount > 0) report.partial++;
          else report.committed++;
        } else {
          report.errors++;
        }
      } else {
        // Expiration alone NEVER releases capacity — keep RECONCILIATION_REQUIRED
        await markReservationReconciliationRequired({
          store,
          collectionPrefix,
          electionId: lease.reservation.electionId,
          idempotencyKey: lease.reservation.idempotencyKey,
          reason: evidence?.reason || 'insufficient_mutation_evidence',
          mutationEvidence: evidence,
          nowMs,
        });
        report.retainedAmbiguous++;
      }
    } catch {
      report.errors++;
      await markReservationReconciliationRequired({
        store,
        collectionPrefix,
        electionId: lease.reservation.electionId,
        idempotencyKey: lease.reservation.idempotencyKey,
        reason: 'reconciliation_worker_error',
        nowMs,
      }).catch(() => {});
    }
  }

  return report;
}

/**
 * Idempotent read-only dry-run discrepancy scanner for migration & auditing.
 * Never modifies counters or releases reservations.
 */
export async function detectCapacityDiscrepancies({ store, collectionPrefix, electionId, maxReservations = 200 }) {
  const col = (n) => billingCol(collectionPrefix, n);
  const counter = normalizeCounter(await store.get(col('election_counts'), electionId), electionId, null);
  const reservations = typeof store?.queryIndexed === 'function'
    ? await store.queryIndexed(col('capacity_reservations'), {
        where: [['electionId', '==', electionId]],
        limit: maxReservations,
      }).catch(() => [])
    : [];

  let sumCommitted = 0;
  let sumOpenReserved = 0;
  const unresolved = [];
  for (const r of reservations || []) {
    sumCommitted += Number(r.committedCount || 0);
    if (r.state === RESERVATION_STATES.RESERVED || r.state === RESERVATION_STATES.RECONCILIATION_REQUIRED) {
      const openQty = Math.max(0, Number(r.requestedCount || 0) - Number(r.committedCount || 0) - Number(r.releasedCount || 0));
      sumOpenReserved += openQty;
      unresolved.push({ reservationId: r.reservationId || `${electionId}_${r.idempotencyKey}`, state: r.state, openQty });
    }
  }

  const discrepancies = [];
  if (counter.consumedCapacity !== sumCommitted) {
    discrepancies.push({ type: 'CONSUMED_MISMATCH', counter: counter.consumedCapacity, reservationsSum: sumCommitted });
  }
  if (counter.reservedCapacity !== sumOpenReserved) {
    discrepancies.push({ type: 'RESERVED_MISMATCH', counter: counter.reservedCapacity, reservationsSum: sumOpenReserved });
  }

  return {
    dryRun: true,
    electionId,
    counter,
    reservationsScanned: (reservations || []).length,
    unresolvedReservations: unresolved,
    discrepancies,
    balanced: discrepancies.length === 0,
  };
}

/**
 * Election gate check for existing election routes (settings.js, voters.js, ai.js).
 * - 'off':     no restrictions, no mutations.
 * - 'audit':   strictly READ-ONLY evaluation — logs hypothetical decisions and
 *              NEVER mutates authoritative election_counts or capacity_reservations!
 * - 'enforce': fail-closed signing config check, signature verification, environment match,
 *              institution ownership check, and transactional capacity reservation.
 */
export async function checkElectionEntitlementGate(
  env,
  store,
  {
    electionId,
    action = 'create',
    additionalVoters = 0,
    idempotencyKey = null,
    requestFingerprint = null,
    authUser = null,
    institutionId = null,
    nowMs = Date.now(),
  }
) {
  const envInfo = validateEnvironmentTuple(env);
  const mode = envInfo.enforcementMode || 'audit';
  if (mode === 'off') {
    return { allowed: true, mode, reason: 'enforcement_disabled', mutated: false };
  }
  const col = (n) => billingCol(envInfo.collectionPrefix, n);
  const effectiveInstId = institutionId || authUser?.institutionId || null;

  try {
    const binding = await store.get(col('election_bindings'), electionId);
    if (!binding) {
      if (mode === 'audit') {
        console.warn(JSON.stringify({ event: 'billing_gate_audit', action, electionId, reason: 'no_binding' }));
        return { allowed: true, mode, auditWarning: 'ELECTION_ENTITLEMENT_REQUIRED', mutated: false };
      }
      return { allowed: false, mode, status: 402, code: 'ELECTION_ENTITLEMENT_REQUIRED' };
    }

    const ent = await store.get(col('entitlements'), binding.entitlementId);
    if (!ent || (ent.A_o !== ACCESS_STATES.BOUND && ent.A_o !== ACCESS_STATES.AVAILABLE)) {
      const code = `ENTITLEMENT_NOT_ACTIVE:${ent?.A_o || 'MISSING'}`;
      if (mode === 'audit') {
        console.warn(JSON.stringify({ event: 'billing_gate_audit', action, electionId, reason: code }));
        return { allowed: true, mode, auditWarning: code, mutated: false };
      }
      return { allowed: false, mode, status: 402, code };
    }

    // Enforce-mode runtime authorization hardening (HF02-E)
    if (mode === 'enforce') {
      if (ent.environment && envInfo.environment && ent.environment !== envInfo.environment) {
        return { allowed: false, mode, status: 403, code: 'ENTITLEMENT_ENVIRONMENT_MISMATCH' };
      }

      if (ent.institutionId) {
        if (!effectiveInstId) {
          return { allowed: false, mode, status: 403, code: 'INSTITUTION_CONTEXT_REQUIRED' };
        }
        if (ent.institutionId !== effectiveInstId) {
          return { allowed: false, mode, status: 403, code: 'INSTITUTION_OWNERSHIP_MISMATCH' };
        }
      }

      const signing = getEntitlementSigningConfig(env);
      if (!signing.configured) {
        return { allowed: false, mode, status: 403, code: 'ENTITLEMENT_SIGNING_CONFIG_MISSING' };
      }
      const sigCheck = await verifyEntitlementSignature(ent, signing.signingSecret, {
        requireSignature: true,
        keyMap: signing.keyMap,
      });
      if (!sigCheck.ok) {
        return { allowed: false, mode, status: 403, code: 'ENTITLEMENT_INTEGRITY_INVALID', reason: sigCheck.reason };
      }
    }

    if (action === 'register_voter' && additionalVoters > 0) {
      if (mode === 'audit') {
        // Strictly read-only hypothetical capacity check — ZERO authoritative mutations!
        const counter = normalizeCounter(await store.get(col('election_counts'), electionId), electionId, binding.entitlementId);
        const maxCap = Number(ent.maxRegisteredVoters || 0);
        const wouldExceed = counter.consumedCapacity + counter.reservedCapacity + Number(additionalVoters) > maxCap;
        if (wouldExceed) {
          console.warn(JSON.stringify({ event: 'billing_gate_audit', action, electionId, reason: 'voter_capacity_exceeded' }));
          return { allowed: true, mode, auditWarning: 'voter_capacity_exceeded', mutated: false };
        }
        return {
          allowed: true,
          mode,
          mutated: false,
          hypotheticalRemaining: maxCap - counter.consumedCapacity - counter.reservedCapacity - Number(additionalVoters),
        };
      }

      // Enforce mode: require stable operation identity & reserve capacity atomically
      const res = await reserveVoterCapacityAtomic({
        store,
        collectionPrefix: envInfo.collectionPrefix,
        electionId,
        entitlementId: binding.entitlementId,
        count: additionalVoters,
        idempotencyKey,
        requestFingerprint,
        expectedEnvironment: envInfo.environment,
        institutionId: effectiveInstId,
        nowMs,
      });
      if (res.status !== 200) {
        return { allowed: false, mode, status: res.status, code: res.body?.error || 'CAPACITY_EXCEEDED' };
      }
      return { allowed: true, mode, mutated: true, ...res.body };
    }

    return { allowed: true, mode, entitlementId: binding.entitlementId, maxRegisteredVoters: ent.maxRegisteredVoters, mutated: false };
  } catch (err) {
    console.error(JSON.stringify({ event: 'billing_gate_error', mode, action, electionId }));
    if (mode === 'audit') return { allowed: true, mode, auditWarning: 'GATE_ERROR', mutated: false };
    return { allowed: false, mode, status: 503, code: 'BILLING_GATE_UNAVAILABLE' };
  }
}

/**
 * Compute a canonical SHA-256 request fingerprint covering all fields that materially
 * affect a voter mutation request (prevents conflicting reuse of an idempotency key).
 */
export async function computeCanonicalRequestFingerprint({
  environment = '',
  institutionId = '',
  electionId = '',
  entitlementId = '',
  route = 'voters_add',
  operation = 'register_voter',
  grade = '',
  section = '',
  names = [],
  count = null,
}) {
  const normalizedNames = Array.isArray(names)
    ? Array.from(new Set(names.map((n) => String(n || '').trim().toUpperCase()).filter(Boolean))).sort()
    : [];
  const canonical = JSON.stringify({
    environment: String(environment || '').toLowerCase(),
    institutionId: String(institutionId || ''),
    electionId: String(electionId || ''),
    entitlementId: String(entitlementId || ''),
    route: String(route || ''),
    operation: String(operation || ''),
    grade: String(grade || '').trim(),
    section: String(section || '').trim().toUpperCase(),
    names: normalizedNames,
    count: count === null ? normalizedNames.length : Number(count),
  });
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/**
 * Derive a stable, deterministic operation identity for voter registration
 * batches when the client omits an explicit x-idempotency-key header.
 * Supports `generation` to distinguish legitimate repeated operations (e.g., re-add after delete).
 */
export async function deriveVoterOperationId({
  environment = '',
  institutionId = '',
  electionId,
  entitlementId = '',
  grade,
  section,
  names = [],
  route = 'voters_add',
  generation = 1,
}) {
  const canonical = JSON.stringify({
    environment: String(environment || '').toLowerCase(),
    institutionId: String(institutionId || ''),
    route: String(route || ''),
    electionId: String(electionId || ''),
    entitlementId: String(entitlementId || ''),
    grade: String(grade || '').trim(),
    section: String(section || '').trim().toUpperCase(),
    generation: Number(generation || 1),
    names: Array.isArray(names)
      ? Array.from(new Set(names.map((n) => String(n || '').trim().toUpperCase()).filter(Boolean))).sort()
      : [],
  });
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(canonical));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `vop_${hex.slice(0, 32)}`;
}

/**
 * HF03: Compute a privacy-preserving deterministic SHA-256 lock ID for a logical
 * voter identity within an election (zero PII stored in lock doc ID).
 */
export async function computeVoterNameLockId(electionId, normalizedName) {
  const payload = `${String(electionId || '')}|${String(normalizedName || '').trim().toUpperCase()}`;
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(payload));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `vnl_${hex.slice(0, 32)}`;
}

/**
 * COST-PAY-007 (B2): Single-pass derivation of both scoped operation ID and immutable
 * logical request fingerprint (independent of mutable DB voter counts).
 */
export async function deriveOperationIdentityAndFingerprint({
  environment = '',
  institutionId = '',
  electionId = '',
  entitlementId = '',
  route = 'voters_add',
  operation = 'register_voter',
  grade = '',
  section = '',
  names = [],
  generation = 1,
}) {
  const normalizedNames = Array.isArray(names)
    ? Array.from(new Set(names.map((n) => String(n || '').trim().toUpperCase()).filter(Boolean))).sort()
    : [];
  const fpPayload = JSON.stringify({
    environment: String(environment || '').toLowerCase(),
    institutionId: String(institutionId || ''),
    electionId: String(electionId || ''),
    entitlementId: String(entitlementId || ''),
    route: String(route || ''),
    operation: String(operation || ''),
    grade: String(grade || '').trim(),
    section: String(section || '').trim().toUpperCase(),
    names: normalizedNames,
  });
  const opPayload = `${fpPayload}|gen:${Number(generation || 1)}`;
  const [fpDigest, opDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(fpPayload)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(opPayload)),
  ]);
  const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  return {
    requestFingerprint: toHex(fpDigest),
    operationId: `vop_${toHex(opDigest)}`,
  };
}

/**
 * COST-PAY-005 (B2): Bounded in-memory TTL cache for shared immutable FX/PPP pricing
 * snapshots. Strictly rejects expired entries and isolates keys by environment.
 */
export function createPricingSnapshotCache({ ttlMs = 5 * 60 * 1000, maxEntries = 64 } = {}) {
  const entries = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  const makeKey = (envName, currency) => `${String(envName || '').toLowerCase()}:${String(currency || '').toUpperCase()}`;

  return {
    get(envName, currency, nowMs = Date.now()) {
      const k = makeKey(envName, currency);
      const item = entries.get(k);
      if (!item || Number(item.expiresAtMs) <= nowMs) {
        if (item) { entries.delete(k); evictions++; }
        misses++;
        return null;
      }
      hits++;
      return item.snapshot;
    },
    set(envName, currency, snapshot, nowMs = Date.now()) {
      if (!snapshot || typeof snapshot !== 'object') return false;
      if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) { entries.delete(oldestKey); evictions++; }
      }
      const k = makeKey(envName, currency);
      entries.set(k, { snapshot, expiresAtMs: nowMs + ttlMs });
      return true;
    },
    invalidate(envName, currency = null) {
      if (currency) {
        entries.delete(makeKey(envName, currency));
        return;
      }
      const prefix = `${String(envName || '').toLowerCase()}:`;
      for (const k of entries.keys()) {
        if (k.startsWith(prefix)) entries.delete(k);
      }
    },
    stats() {
      const total = hits + misses;
      return { hits, misses, evictions, size: entries.size, hitRatio: total > 0 ? hits / total : 0 };
    },
  };
}

/**
 * COST-PAY-011: Adapter-boundary billing store instrumentation wrapper.
 * Tracks exact reads, writes, deletes, queries, returned docs, transaction attempts/retries
 * strictly in memory with zero persistent database writes.
 */
export function createInstrumentedBillingStore(baseStore, persistence = null) {
  const m = {
    reads: 0,
    writes: 0,
    committedWrites: 0,
    abortedWrites: 0,
    deletes: 0,
    queries: 0,
    returnedDocs: 0,
    txAttempts: 0,
    txRetries: 0,
  };
  const wrap = {
    // Generic stores expose logical acknowledgements only. A REST store supplies
    // the observed outcomes, including deletes, after coalescing and retries.
    metrics: () => persistence ? ({
      ...m, ...persistence, committedWrites: persistence.confirmedMutations,
      abortedWrites: persistence.abandonedMutations + persistence.rejectedMutations,
      ambiguousWrites: persistence.ambiguousMutations,
    }) : ({ ...m }),
    resetMetrics: () => {
      if (persistence) for (const k of Object.keys(persistence)) persistence[k] = 0;
      m.reads = 0; m.writes = 0; m.committedWrites = 0; m.abortedWrites = 0;
      m.deletes = 0; m.queries = 0; m.returnedDocs = 0;
      m.txAttempts = 0; m.txRetries = 0;
    },
    async get(col, id, ...rest) {
      m.reads++;
      return baseStore.get(col, id, ...rest);
    },
    async set(col, id, data, ...rest) {
      m.writes++;
      const res = await baseStore.set(col, id, data, ...rest);
      m.committedWrites++;
      return res;
    },
    async delete(col, id, ...rest) {
      m.deletes++;
      return baseStore.delete?.(col, id, ...rest);
    },
    async queryIndexed(col, ...rest) {
      m.queries++;
      const res = await baseStore.queryIndexed(col, ...rest);
      const count = Array.isArray(res) ? res.length : 0;
      m.returnedDocs += count;
      // Firestore charges at least 1 read per query returning 0 docs
      m.reads += Math.max(1, count);
      return res;
    },
    async runTransaction(fn, ...rest) {
      let firstAttempt = true;
      let lastPendingWrites = 0;
      const result = await baseStore.runTransaction(async (tx, ...args) => {
        m.txAttempts++;
        if (!firstAttempt) {
          m.txRetries++;
          m.abortedWrites += lastPendingWrites;
        }
        firstAttempt = false;
        let attemptWrites = 0;
        lastPendingWrites = 0;
        const meteredTx = {
          get: async (c, id, ...txRest) => { m.reads++; return tx.get(c, id, ...txRest); },
          set: async (c, id, d, ...txRest) => {
            m.writes++;
            attemptWrites++;
            lastPendingWrites = attemptWrites;
            return tx.set(c, id, d, ...txRest);
          },
          delete: async (c, id, ...txRest) => { m.deletes++; return tx.delete?.(c, id, ...txRest); },
        };
        try {
          return await fn(meteredTx, ...args);
        } catch (err) {
          m.abortedWrites += attemptWrites;
          lastPendingWrites = 0;
          throw err;
        }
      }, ...rest);
      m.committedWrites += lastPendingWrites;
      return result;
    },
  };
  return wrap;
}
