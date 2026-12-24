// E-Boto Post-Payment License Fulfillment Module (PAY-FUL-001)
//
// Extends the existing canonical `billing_{env}_entitlements` collection (keyed by orderId)
// into customer-facing Institutional Election Licenses without introducing a competing
// entitlement collection or modifying election engine resources.
//
// Guarantees:
//   - |Licenses(order)| <= 1 (1-to-1 with canonical entitlement keyed by orderId)
//   - Immutable ownerAccountId, orderId, providerTransactionId, environment, planSnapshot
//   - Collision-resistant non-sequential customer-facing licenseReference (never an auth credential)
//   - Independent paymentStatus, fulfillmentStatus, accessStatus, assignmentStatus dimensions
//   - Election allowance fixed at 1 per eligible purchase
//   - Strict owner + institution + environment isolation on all reads
//   - Zero election creation, assignment, activation, or consumption during fulfillment
//   - Zero sensitive data stored or leaked in customer-facing license views

import { billingCol } from './billing-env.js';
import {
  evaluateLicenseExtensionEligibility,
  getBaseCapacity,
  getEffectiveCapacity,
} from './capacity-extension.js';
import {
  ACCESS_STATES,
  BINDING_STATES,
  PAYMENT_STATES,
  REVIEW_STATES,
} from './payment-state.js';

export const LICENSE_SCHEMA_VERSION = 2;
export const DEFAULT_ELECTION_ALLOWANCE = 1;

const REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // Crockford-safe (no 0/O/1/I)
const PLAN_NAMES = Object.freeze({
  0: 'Free',
  1: 'Essential',
  2: 'Standard',
  3: 'Professional',
  4: 'Institutional',
  5: 'Enterprise',
});

const PLAN_CODES = Object.freeze({
  0: 'free',
  1: 'essential',
  2: 'standard',
  3: 'professional',
  4: 'institutional',
  5: 'enterprise',
});

/**
 * Resolves Web Crypto safely across Cloudflare Workers and Node 18 test runtimes.
 */
function resolveWebCrypto() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    return globalThis.crypto;
  }
  return null;
}

/**
 * Generates a collision-resistant, non-sequential human-readable License Reference.
 * Format: EBL-XXXXX-XXXXX (10 chars from 32-char unambiguous alphabet = ~50 bits entropy).
 * Possession of a License Reference never grants access.
 */
export function generateLicenseReference(cryptoImpl = resolveWebCrypto()) {
  const bytes = new Uint8Array(10);
  if (cryptoImpl && typeof cryptoImpl.getRandomValues === 'function') {
    cryptoImpl.getRandomValues(bytes);
  } else {
    throw new Error('LICENSE_CRYPTO_UNAVAILABLE');
  }
  let out = '';
  for (let i = 0; i < 10; i++) {
    out += REF_ALPHABET[bytes[i] & 31];
  }
  return `EBL-${out.slice(0, 5)}-${out.slice(5, 10)}`;
}

/**
 * Builds an immutable purchased plan snapshot from the validated server-side order.
 * Historical purchases are never reinterpreted using later pricing configuration.
 */
export function buildPlanSnapshot(order) {
  const tierId = Number.isInteger(Number(order?.tier))
    ? Number(order.tier)
    : Number.isInteger(Number(order?.plan?.id))
      ? Number(order.plan.id)
      : null;
  const maxVoters = Number.isInteger(Number(order?.maxRegisteredVoters))
    ? Number(order.maxRegisteredVoters)
    : Number.isInteger(Number(order?.plan?.maxVoters))
      ? Number(order.plan.maxVoters)
      : Number.isInteger(Number(order?.plan?.maxRegisteredVoters))
        ? Number(order.plan.maxRegisteredVoters)
        : null;
  const rawName = order?.plan?.name || order?.planKey || (tierId !== null ? PLAN_NAMES[tierId] : null) || 'Standard';
  const normalizedName = String(rawName).trim();
  const displayName = normalizedName.charAt(0).toUpperCase() + normalizedName.slice(1);
  const code = String(order?.plan?.code || order?.planKey || (tierId !== null ? PLAN_CODES[tierId] : 'standard')).trim().toLowerCase();

  return {
    id: tierId,
    code,
    name: displayName,
    maxRegisteredVoters: maxVoters,
    baseCapacity: maxVoters,
    capacityType: order?.capacityType === 'custom' ? 'custom' : 'fixed',
    electionAllowance: DEFAULT_ELECTION_ALLOWANCE,
    pricingVersion: order?.price?.version || order?.algorithmVersion || null,
    countryCode: order?.countryCode || order?.price?.country || null,
    displayCurrency: order?.display?.currency || order?.displayCurrency || order?.price?.display?.currency || null,
    paymentCurrency: order?.payment?.currency || order?.paymentCurrency || order?.price?.payment?.currency || order?.price?.currency || null,
  };
}

/**
 * Maps internal payment, access, and binding states into authoritative PAY-FUL-001
 * independent customer-facing status dimensions.
 */
export function deriveLicenseStatuses({ order, entitlement, envLabel = 'sandbox' }) {
  const P_o = String(order?.P_o || (order?.status === 'paid' ? PAYMENT_STATES.PAID : PAYMENT_STATES.UNPAID)).toUpperCase();
  const A_o = String(entitlement?.A_o || order?.A_o || ACCESS_STATES.NOT_ISSUED).toUpperCase();
  const B_o = String(entitlement?.B_o || order?.B_o || BINDING_STATES.UNBOUND).toUpperCase();
  const R_o = String(order?.R_o || REVIEW_STATES.NONE).toUpperCase();
  const hasEnt = Boolean(entitlement && (entitlement.entitlementId || entitlement.orderId));

  let paymentStatus = 'pending';
  if (P_o === PAYMENT_STATES.PAID) paymentStatus = 'verified';
  else if (P_o === PAYMENT_STATES.PARTIALLY_REFUNDED) paymentStatus = 'partially_refunded';
  else if (P_o === PAYMENT_STATES.REFUNDED) paymentStatus = 'refunded';
  else if (P_o === PAYMENT_STATES.DISPUTED) paymentStatus = 'disputed';
  else if (P_o === PAYMENT_STATES.CHARGEBACK) paymentStatus = 'chargeback';
  else if (P_o === PAYMENT_STATES.FAILED) paymentStatus = 'failed';
  else if (P_o === PAYMENT_STATES.CANCELED) paymentStatus = 'canceled';
  else if (P_o === PAYMENT_STATES.PROCESSING || P_o === PAYMENT_STATES.UNKNOWN) paymentStatus = 'pending';

  let fulfillmentStatus = 'awaiting_verification';
  if (hasEnt) {
    fulfillmentStatus = 'issued';
  } else if (R_o === REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED || R_o === REVIEW_STATES.DUPLICATE_CAPTURE) {
    fulfillmentStatus = 'under_reconciliation';
  } else if (P_o === PAYMENT_STATES.PAID || P_o === PAYMENT_STATES.PARTIALLY_REFUNDED) {
    fulfillmentStatus = 'awaiting_issuance';
  } else if (P_o === PAYMENT_STATES.FAILED || P_o === PAYMENT_STATES.CANCELED) {
    fulfillmentStatus = 'failed';
  }

  let accessStatus = 'unavailable';
  if (A_o === ACCESS_STATES.REVOKED) accessStatus = 'revoked';
  else if (A_o === ACCESS_STATES.SUSPENDED) accessStatus = 'suspended';
  else if (A_o === ACCESS_STATES.PAYMENT_REVIEW || R_o === REVIEW_STATES.SECURITY_HOLD || R_o === REVIEW_STATES.COUNTRY_MISMATCH || R_o === REVIEW_STATES.COUNTRY_MISSING || R_o === REVIEW_STATES.AMOUNT_MISMATCH || R_o === REVIEW_STATES.DUPLICATE_CAPTURE) {
    accessStatus = 'under_review';
  } else if (A_o === ACCESS_STATES.AVAILABLE || A_o === ACCESS_STATES.BOUND) {
    accessStatus = 'available';
  } else if (hasEnt) {
    accessStatus = 'under_review';
  }

  // Newly issued licenses under PAY-FUL-001 are strictly unassigned.
  // Existing legacy bound entitlements retain their intact assignment status.
  const hasBoundElection = Boolean(entitlement?.boundElectionId);
  const assignmentStatus = (hasBoundElection || B_o === BINDING_STATES.BOUND || B_o === BINDING_STATES.FROZEN)
    ? 'assigned'
    : 'unassigned';

  // Sandbox isolation invariant: sandbox records are always tagged sandbox.
  const environment = (entitlement?.environment || order?.environment || envLabel) === 'live' ? 'live' : 'sandbox';

  return {
    paymentStatus,
    fulfillmentStatus,
    accessStatus,
    assignmentStatus,
    environment,
    isRestricted: accessStatus === 'under_review' || accessStatus === 'suspended' || accessStatus === 'revoked',
    isEligibleForProduction: environment === 'live' && paymentStatus === 'verified' && accessStatus === 'available',
  };
}

/**
 * Generates a non-sensitive customer-facing notice matching independent status dimensions.
 */
function buildCustomerNotice(statuses, order) {
  if (statuses.accessStatus === 'revoked') {
    return statuses.paymentStatus === 'chargeback'
      ? 'Access to this license has been revoked due to a payment dispute. Historical purchase records remain preserved.'
      : 'This license has been revoked following a full refund. Historical purchase records remain preserved.';
  }
  if (statuses.accessStatus === 'suspended') {
    return 'Access to this license is temporarily suspended while a financial or security review is completed.';
  }
  if (statuses.accessStatus === 'under_review') {
    const r = String(order?.R_o || '').toUpperCase();
    if (r === REVIEW_STATES.COUNTRY_MISMATCH || r === REVIEW_STATES.COUNTRY_MISSING) {
      return 'Your payment was recorded. Billing-country verification is in progress before access becomes available.';
    }
    if (r === REVIEW_STATES.DUPLICATE_CAPTURE) {
      return 'A duplicate payment signal is under review. Do not submit another payment.';
    }
    return 'Your payment was received and is under verification before license access becomes available.';
  }
  if (statuses.fulfillmentStatus === 'issued' && statuses.accessStatus === 'available') {
    if (statuses.paymentStatus === 'partially_refunded') {
      return 'A partial refund was processed on this purchase. Your license status reflects the adjusted order.';
    }
    if (statuses.assignmentStatus === 'assigned') {
      return 'This institutional election license is verified and currently assigned to an election.';
    }
    return 'Your institutional election license is verified and ready for your account.';
  }
  if (statuses.fulfillmentStatus === 'awaiting_issuance' || statuses.fulfillmentStatus === 'under_reconciliation') {
    return 'Your payment is being confirmed and your license is being prepared. Please check back shortly.';
  }
  return null;
}

/**
 * Pure centralized builder for canonical fulfilled license records stored in
 * `billing_{env}_entitlements/{orderId}`.
 *
 * Idempotent: preserves licenseReference, issuedAt, issuedAtMs, planSnapshot,
 * ownerAccountId, orderId, providerTransactionId, and boundElectionId from any
 * existing record so duplicate webhooks, refreshes, retries, or reconciliation
 * never overwrite immutable fields or create duplicates.
 */
export function buildFulfilledLicenseRecord({
  order,
  existingEnt = null,
  projected,
  providerTxId,
  envCfg,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
  cryptoImpl = resolveWebCrypto(),
}) {
  const orderId = order.orderId || order.id;
  if (!orderId) throw new Error('FULFILLMENT_ORDER_ID_REQUIRED');
  if (!order.uid) throw new Error('FULFILLMENT_OWNER_ACCOUNT_REQUIRED');

  const envLabel = envCfg?.environment === 'live' ? 'live' : 'sandbox';
  if (order.environment && order.environment !== envLabel) {
    throw new Error('FULFILLMENT_ENVIRONMENT_MISMATCH');
  }

  const maxRegisteredVoters = Number(order.maxRegisteredVoters ?? order.plan?.maxVoters ?? order.plan?.maxRegisteredVoters);
  if (!Number.isInteger(maxRegisteredVoters) || maxRegisteredVoters <= 0) {
    throw new Error('FULFILLMENT_CAPACITY_INVALID');
  }

  const licenseId = existingEnt?.licenseId || existingEnt?.entitlementId || orderId;
  const licenseReference = existingEnt?.licenseReference || generateLicenseReference(cryptoImpl);
  const planSnapshot = existingEnt?.planSnapshot || buildPlanSnapshot(order);
  const ownerAccountId = existingEnt?.ownerAccountId || existingEnt?.uid || order.uid;
  const boundElectionId = existingEnt?.boundElectionId || null;

  const statuses = deriveLicenseStatuses({
    order: { ...order, P_o: projected.P_o, A_o: projected.A_o, B_o: projected.B_o, R_o: projected.R_o },
    entitlement: { entitlementId: orderId, orderId, A_o: projected.A_o, B_o: projected.B_o, boundElectionId, environment: envLabel },
    envLabel,
  });

  const activeState = envCfg?.entitlementActiveState || (envLabel === 'live' ? 'active' : 'sandbox_paid');
  const legacyState = (projected.A_o === ACCESS_STATES.AVAILABLE || projected.A_o === ACCESS_STATES.BOUND)
    ? activeState
    : String(projected.A_o).toLowerCase();

  return {
    ...(existingEnt || {}), // keeps the capacity ledger and reservation across parent-order events
    // Existing entitlement fields preserved 100% for backward compatibility
    entitlementId: orderId,
    orderId,
    uid: ownerAccountId,
    institutionId: existingEnt?.institutionId || order.institutionId || ownerAccountId,
    tier: existingEnt?.tier ?? order.tier,
    maxRegisteredVoters: existingEnt?.maxRegisteredVoters ?? maxRegisteredVoters,
    environment: envLabel,
    state: legacyState,
    A_o: projected.A_o,
    B_o: projected.B_o,
    boundElectionId,
    sigKeyVersion: existingEnt?.sigKeyVersion || 'v1',
    issuedAtMs: existingEnt?.issuedAtMs || nowMs,
    updatedAtMs: nowMs,
    updatedAt: nowIso,

    // PAY-FUL-001 Institutional Election License fields
    schemaVersion: LICENSE_SCHEMA_VERSION,
    licenseId,
    licenseReference,
    ownerAccountId,
    providerTransactionId: existingEnt?.providerTransactionId || order.paddleTransactionId || order.transactionId || providerTxId || null,
    planId: existingEnt?.planId ?? (planSnapshot.id !== null ? planSnapshot.id : order.tier),
    planSnapshot,
    baseCapacity: existingEnt?.baseCapacity ?? maxRegisteredVoters,
    additionalCapacity: Number(existingEnt?.additionalCapacity ?? 0),
    effectiveCapacity: Number(existingEnt?.effectiveCapacity ?? existingEnt?.maximumRegisteredVoters ?? maxRegisteredVoters),
    capacityType: existingEnt?.capacityType || (order?.capacityType === 'custom' ? 'custom' : 'fixed'),
    capacityExtensionCount: Number(existingEnt?.capacityExtensionCount ?? 0),
    appliedExtensionIds: Array.isArray(existingEnt?.appliedExtensionIds) ? existingEnt.appliedExtensionIds : [],
    maximumRegisteredVoters: Number(existingEnt?.effectiveCapacity ?? existingEnt?.maximumRegisteredVoters ?? maxRegisteredVoters),
    electionAllowance: existingEnt?.electionAllowance ?? DEFAULT_ELECTION_ALLOWANCE,
    paymentStatus: statuses.paymentStatus,
    fulfillmentStatus: 'issued',
    accessStatus: statuses.accessStatus,
    assignmentStatus: statuses.assignmentStatus,
    issuedAt: existingEnt?.issuedAt || new Date(existingEnt?.issuedAtMs || nowMs).toISOString(),
  };
}

/**
 * Validates strict account ownership + environment isolation for a license/order pair.
 */
export function isLicenseOwnedBy({ order, entitlement, authUser, envLabel }) {
  if (!authUser?.uid || !order) return false;
  const userInst = authUser.institutionId || authUser.uid;
  const orderEnv = order.environment || 'sandbox';
  if (orderEnv !== envLabel) return false;
  if (order.uid !== authUser.uid) return false;
  if (order.institutionId && order.institutionId !== userInst) return false;
  if (entitlement) {
    if ((entitlement.environment || envLabel) !== envLabel) return false;
    if ((entitlement.ownerAccountId || entitlement.uid) !== authUser.uid) return false;
    if (entitlement.orderId !== (order.orderId || order.id)) return false;
    if (entitlement.institutionId && order.institutionId && entitlement.institutionId !== order.institutionId) return false;
  }
  return true;
}

/**
 * Maps an authoritative (order, entitlement) pair into a safe, allowlisted customer-facing
 * License DTO using PAY-FUL-001 terminology. Never exposes secrets, raw UIDs, or card data.
 */
export function toPublicLicenseView({ order, entitlement, envLabel = 'sandbox' }) {
  if (!order || !entitlement) return null;
  const statuses = deriveLicenseStatuses({ order, entitlement, envLabel });
  const snapshot = entitlement.planSnapshot || buildPlanSnapshot(order);
  const baseCapacity = getBaseCapacity(entitlement) || Number(snapshot.baseCapacity ?? snapshot.maxRegisteredVoters ?? 0);
  const additionalCapacity = Math.max(0, Number(entitlement.additionalCapacity ?? 0));
  const effectiveCapacity = getEffectiveCapacity(entitlement) || (baseCapacity + additionalCapacity);
  const maxVoters = effectiveCapacity;
  const orderId = order.orderId || order.id;
  const extEligibility = evaluateLicenseExtensionEligibility({ order, entitlement, envLabel });

  // Deterministic display fallback for pre-PAY-FUL-001 legacy entitlements without stored licenseReference
  const fallbackRef = `EBL-${String(orderId).slice(0, 5).toUpperCase()}-${String(orderId).slice(-5).toUpperCase()}`;

  return {
    licenseId: entitlement.licenseId || entitlement.entitlementId || orderId,
    licenseReference: entitlement.licenseReference || fallbackRef,
    orderId,
    environment: statuses.environment,
    sandbox: statuses.environment === 'sandbox',
    purchasedPlan: {
      id: snapshot.id,
      code: snapshot.code,
      name: snapshot.name,
    },
    planSnapshot: {
      id: snapshot.id,
      code: snapshot.code,
      name: snapshot.name,
      maxRegisteredVoters: maxVoters,
      electionAllowance: entitlement.electionAllowance ?? DEFAULT_ELECTION_ALLOWANCE,
      countryCode: snapshot.countryCode || order.countryCode || null,
      displayCurrency: snapshot.displayCurrency || null,
      paymentCurrency: snapshot.paymentCurrency || null,
    },
    baseCapacity,
    additionalCapacity,
    effectiveCapacity,
    capacityType: entitlement.capacityType || snapshot.capacityType || 'fixed',
    capacityExtensionCount: Number(entitlement.capacityExtensionCount ?? 0),
    extensionEligibility: {
      eligible: extEligibility.eligible,
      code: extEligibility.code || null,
      reason: extEligibility.reason || null,
    },
    maximumRegisteredVoters: maxVoters,
    electionAllowance: entitlement.electionAllowance ?? DEFAULT_ELECTION_ALLOWANCE,
    paymentStatus: statuses.paymentStatus,
    fulfillmentStatus: statuses.fulfillmentStatus,
    accessStatus: statuses.accessStatus,
    assignmentStatus: statuses.assignmentStatus,
    boundElectionId: entitlement.boundElectionId || null,
    organizationName: order.organizationName || null,
    receiptAvailable: Boolean(order.settledTotals || entitlement.providerTransactionId || order.transactionId),
    issuedAt: entitlement.issuedAt || (entitlement.issuedAtMs ? new Date(entitlement.issuedAtMs).toISOString() : null),
    updatedAt: entitlement.updatedAt || (entitlement.updatedAtMs ? new Date(entitlement.updatedAtMs).toISOString() : null),
    schemaVersion: entitlement.schemaVersion || 1,
    customerNotice: buildCustomerNotice(statuses, order),
    // Internal state hints kept read-only for UI compatibility without leaking sensitive internals
    A_o: entitlement.A_o || order.A_o || ACCESS_STATES.NOT_ISSUED,
    B_o: entitlement.B_o || order.B_o || BINDING_STATES.UNBOUND,
  };
}

/**
 * Queries all authorized Institutional Election Licenses for an authenticated account
 * using the existing indexed `orders` query (`uid ASC, createdAtMs DESC`) + keyed
 * `entitlements/{orderId}` lookups. Zero new composite index or collection required.
 */
export async function listAccountLicenses({ store, collectionPrefix, authUser, envLabel = 'sandbox', limit = 25 }) {
  if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 25));
  const ordersCol = billingCol(collectionPrefix, 'orders');
  const entsCol = billingCol(collectionPrefix, 'entitlements');

  const orders = await store.queryIndexed(ordersCol, {
    where: [['uid', '==', authUser.uid]],
    orderBy: [['createdAtMs', 'DESCENDING']],
    limit: safeLimit,
  });

  const scopedOrders = (orders || []).filter((o) => isLicenseOwnedBy({ order: o, entitlement: null, authUser, envLabel }));

  const entResults = await Promise.all(
    scopedOrders.map((o) => store.get(entsCol, o.orderId || o.id).catch(() => null))
  );

  const licenses = [];
  const pendingOrders = [];

  for (let i = 0; i < scopedOrders.length; i++) {
    const order = scopedOrders[i];
    const ent = entResults[i];
    if (ent && isLicenseOwnedBy({ order, entitlement: ent, authUser, envLabel })) {
      const dto = toPublicLicenseView({ order, entitlement: ent, envLabel });
      if (dto) licenses.push(dto);
    } else if (
      order.status === 'paid' ||
      order.P_o === PAYMENT_STATES.PAID ||
      order.P_o === PAYMENT_STATES.PROCESSING ||
      order.R_o === REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED
    ) {
      pendingOrders.push({
        orderId: order.orderId || order.id,
        planName: buildPlanSnapshot(order).name,
        maximumRegisteredVoters: Number(order.maxRegisteredVoters ?? order.plan?.maxVoters ?? 0),
        paymentStatus: order.P_o === PAYMENT_STATES.PAID ? 'verified' : 'pending',
        fulfillmentStatus: order.P_o === PAYMENT_STATES.PAID ? 'awaiting_issuance' : 'awaiting_verification',
        updatedAt: order.updatedAt || (order.updatedAtMs ? new Date(order.updatedAtMs).toISOString() : null),
      });
    }
  }

  const counts = {
    all: licenses.length,
    available: licenses.filter((l) => l.accessStatus === 'available' && l.assignmentStatus === 'unassigned').length,
    assigned: licenses.filter((l) => l.assignmentStatus === 'assigned' && l.accessStatus === 'available').length,
    restricted: licenses.filter((l) => l.accessStatus !== 'available').length,
  };

  return {
    status: 200,
    body: {
      sandbox: envLabel === 'sandbox',
      environment: envLabel,
      licenses,
      counts,
      pendingOrders,
    },
  };
}

/**
 * Retrieves a single authorized license strictly scoped to the authenticated account
 * and environment. Returns 404 for nonexistent, wrong-owner, or wrong-environment IDs.
 */
export async function getAccountLicense({ store, collectionPrefix, authUser, envLabel = 'sandbox', licenseId }) {
  if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
  const id = String(licenseId || '').trim();
  if (!id) return { status: 400, body: { error: 'LICENSE_ID_INVALID' } };

  const ordersCol = billingCol(collectionPrefix, 'orders');
  const entsCol = billingCol(collectionPrefix, 'entitlements');

  const [order, ent] = await Promise.all([
    store.get(ordersCol, id),
    store.get(entsCol, id),
  ]);

  if (!order || !ent || !isLicenseOwnedBy({ order, entitlement: ent, authUser, envLabel })) {
    return { status: 404, body: { error: 'LICENSE_NOT_FOUND' } };
  }

  const dto = toPublicLicenseView({ order, entitlement: ent, envLabel });
  return {
    status: 200,
    body: {
      sandbox: envLabel === 'sandbox',
      environment: envLabel,
      license: dto,
    },
  };
}
