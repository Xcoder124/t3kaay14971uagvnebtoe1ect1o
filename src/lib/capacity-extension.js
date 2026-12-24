// E-Boto Capacity Extension Domain Module (ACL-001)
//
// Manages persistent, auditable post-purchase registered voter capacity extensions
// bound strictly to a single existing Institutional Election License.
//
// Non-negotiable invariants:
//   - C_effective = C_base + sum(C_eligible_extensions)
//   - electionAllowance remains strictly 1 (electionAllowanceDelta === 0)
//   - Extension NEVER creates a second license record
//   - Extension NEVER creates, assigns, activates, or consumes an election
//   - Original licenseId, licenseReference, baseCapacity, and planSnapshot remain immutable
//   - Financial restrictions on parent license block new extension purchases
//   - Financial reversals/disputes on an extension order reduce ONLY that extension's
//     eligibility without corrupting the parent license or other verified extensions

import { ACCESS_STATES, PAYMENT_STATES, REVIEW_STATES } from './payment-state.js';

export const CAPACITY_EXTENSION_SCHEMA_VERSION = 1;

export const EXTENSION_ELIGIBILITY = Object.freeze({
  PENDING: 'pending',
  ELIGIBLE: 'eligible',
  UNDER_REVIEW: 'under_review',
  SUSPENDED: 'suspended',
  REVOKED: 'revoked',
});

/**
 * Checks whether an existing license is eligible to accept a new capacity extension purchase.
 * Blocks restricted, revoked, suspended, under-review, or wrong-environment licenses.
 */
export function evaluateLicenseExtensionEligibility({ order, entitlement, envLabel = 'sandbox' }) {
  if (!order || !entitlement) {
    return { eligible: false, code: 'LICENSE_NOT_FOUND', reason: 'License record does not exist.' };
  }
  const entEnv = entitlement.environment || order.environment; // missing or unknown fails closed
  if (entEnv !== envLabel) {
    return { eligible: false, code: 'ENVIRONMENT_MISMATCH', reason: 'License belongs to a different environment.' };
  }

  const A_o = String(entitlement.A_o || order.A_o || ACCESS_STATES.NOT_ISSUED).toUpperCase();
  const R_o = String(order.R_o || REVIEW_STATES.NONE).toUpperCase();
  const P_o = String(order.P_o || PAYMENT_STATES.UNPAID).toUpperCase();

  if (A_o === ACCESS_STATES.REVOKED || P_o === PAYMENT_STATES.REFUNDED || P_o === PAYMENT_STATES.CHARGEBACK) {
    return { eligible: false, code: 'LICENSE_REVOKED', reason: 'Revoked licenses cannot receive capacity extensions.' };
  }
  if (A_o === ACCESS_STATES.SUSPENDED) {
    return { eligible: false, code: 'LICENSE_SUSPENDED', reason: 'Suspended licenses cannot receive capacity extensions.' };
  }
  if (
    A_o === ACCESS_STATES.PAYMENT_REVIEW ||
    R_o === REVIEW_STATES.SECURITY_HOLD ||
    R_o === REVIEW_STATES.COUNTRY_MISMATCH ||
    R_o === REVIEW_STATES.COUNTRY_MISSING ||
    R_o === REVIEW_STATES.AMOUNT_MISMATCH ||
    R_o === REVIEW_STATES.DUPLICATE_CAPTURE
  ) {
    return { eligible: false, code: 'LICENSE_UNDER_REVIEW', reason: 'Licenses under financial or security review cannot be extended until cleared.' };
  }
  if (A_o !== ACCESS_STATES.AVAILABLE && A_o !== ACCESS_STATES.BOUND) {
    return { eligible: false, code: 'LICENSE_NOT_ACTIVE', reason: 'Only verified active licenses can be extended.' };
  }
  const currentEff = getEffectiveCapacity(entitlement);
  if (currentEff >= 15000) {
    return { eligible: false, code: 'CAPACITY_AT_SELF_SERVE_MAX', reason: 'This license is already at the maximum self-serve capacity of 15,000 registered voters.' };
  }
  return { eligible: true, code: null, reason: null, currentEffectiveCapacity: currentEff };
}

/**
 * Returns the immutable base purchased capacity of a license record.
 */
export function getBaseCapacity(entitlement) {
  const raw =
    entitlement?.baseCapacity ??
    entitlement?.planSnapshot?.baseCapacity ??
    entitlement?.planSnapshot?.maxRegisteredVoters ??
    entitlement?.maximumRegisteredVoters ??
    entitlement?.maxRegisteredVoters ??
    0;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Returns the current effective capacity of a license record.
 */
export function getEffectiveCapacity(entitlement) {
  const raw =
    entitlement?.effectiveCapacity ??
    entitlement?.maximumRegisteredVoters ??
    entitlement?.maxRegisteredVoters ??
    getBaseCapacity(entitlement);
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Recomputes effective capacity strictly from immutable baseCapacity + sum of ELIGIBLE extensions.
 * Idempotently deduplicates by extensionId.
 */
export function recomputeEffectiveCapacity({ baseCapacity, extensions = [] }) {
  const base = Number(baseCapacity);
  if (!Number.isInteger(base) || base <= 0) {
    throw new Error('BASE_CAPACITY_INVALID');
  }
  const seen = new Set();
  let additionalCapacity = 0;
  let eligibleCount = 0;
  const appliedExtensionIds = [];

  for (const ext of extensions) {
    if (!ext || !ext.extensionId || seen.has(ext.extensionId)) continue;
    seen.add(ext.extensionId);
    if (ext.eligibilityStatus === EXTENSION_ELIGIBILITY.ELIGIBLE) {
      const delta = Number(ext.additionalCapacity);
      if (Number.isInteger(delta) && delta > 0) {
        additionalCapacity += delta;
        eligibleCount += 1;
        appliedExtensionIds.push(ext.extensionId);
      }
    }
  }

  return {
    baseCapacity: base,
    additionalCapacity,
    effectiveCapacity: base + additionalCapacity,
    eligibleExtensionCount: eligibleCount,
    appliedExtensionIds: appliedExtensionIds.sort(),
    electionAllowance: 1, // Strict invariant
  };
}

/**
 * Derives an extension record's eligibilityStatus from the extension order's projected payment/access states.
 */
export function deriveExtensionEligibility({ P_o, A_o, R_o }) {
  const p = String(P_o || '').toUpperCase();
  const a = String(A_o || '').toUpperCase();
  const r = String(R_o || '').toUpperCase();

  if (a === ACCESS_STATES.REVOKED || p === PAYMENT_STATES.REFUNDED || p === PAYMENT_STATES.CHARGEBACK) {
    return EXTENSION_ELIGIBILITY.REVOKED;
  }
  if (a === ACCESS_STATES.SUSPENDED) {
    return EXTENSION_ELIGIBILITY.SUSPENDED;
  }
  if (
    a === ACCESS_STATES.PAYMENT_REVIEW ||
    r === REVIEW_STATES.SECURITY_HOLD ||
    r === REVIEW_STATES.COUNTRY_MISMATCH ||
    r === REVIEW_STATES.COUNTRY_MISSING ||
    r === REVIEW_STATES.AMOUNT_MISMATCH ||
    r === REVIEW_STATES.DUPLICATE_CAPTURE
  ) {
    return EXTENSION_ELIGIBILITY.UNDER_REVIEW;
  }
  if (p === PAYMENT_STATES.PAID || p === PAYMENT_STATES.PARTIALLY_REFUNDED) {
    if (a === ACCESS_STATES.AVAILABLE || a === ACCESS_STATES.BOUND) {
      return EXTENSION_ELIGIBILITY.ELIGIBLE;
    }
  }
  return EXTENSION_ELIGIBILITY.PENDING;
}

/**
 * Builds an immutable, auditable capacity extension record for `billing_{env}_capacity_extensions/{extensionId}`.
 * Preserves createdAt/createdAtMs/additionalCapacity/licenseId/licenseReference on replay.
 */
export function buildCapacityExtensionRecord({
  extensionOrder,
  parentEntitlement,
  existingExt = null,
  projected,
  providerTxId = null,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
}) {
  const orderId = extensionOrder.orderId || extensionOrder.id;
  const extensionId = existingExt?.extensionId || orderId;
  const licenseId = existingExt?.licenseId || extensionOrder.targetLicenseId || parentEntitlement.licenseId || parentEntitlement.entitlementId;
  const licenseReference = existingExt?.licenseReference || parentEntitlement.licenseReference || null;
  const additionalCapacity = Number(existingExt?.additionalCapacity ?? extensionOrder.additionalCapacity);
  if (!Number.isInteger(additionalCapacity) || additionalCapacity <= 0) {
    throw new Error('EXTENSION_ADDITIONAL_CAPACITY_INVALID');
  }

  const eligibilityStatus = deriveExtensionEligibility({
    P_o: projected.P_o,
    A_o: projected.A_o,
    R_o: projected.R_o,
  });

  const paymentStatus = projected.P_o === PAYMENT_STATES.PAID
    ? 'verified'
    : projected.P_o === PAYMENT_STATES.PARTIALLY_REFUNDED
      ? 'partially_refunded'
      : projected.P_o === PAYMENT_STATES.REFUNDED
        ? 'refunded'
        : projected.P_o === PAYMENT_STATES.CHARGEBACK
          ? 'chargeback'
          : projected.P_o === PAYMENT_STATES.DISPUTED
            ? 'disputed'
            : projected.P_o === PAYMENT_STATES.FAILED
              ? 'failed'
              : projected.P_o === PAYMENT_STATES.CANCELED
                ? 'canceled'
                : 'pending';

  const fulfillmentStatus = eligibilityStatus === EXTENSION_ELIGIBILITY.ELIGIBLE
    ? 'applied'
    : eligibilityStatus === EXTENSION_ELIGIBILITY.REVOKED
      ? 'revoked'
      : eligibilityStatus === EXTENSION_ELIGIBILITY.SUSPENDED
        ? 'suspended'
        : eligibilityStatus === EXTENSION_ELIGIBILITY.UNDER_REVIEW
          ? 'under_review'
          : 'awaiting_verification';

  const baseCap = existingExt?.baseCapacityAtPurchase ?? getBaseCapacity(parentEntitlement);
  const effBefore = existingExt?.effectiveCapacityBefore ?? getEffectiveCapacity(parentEntitlement);

  return {
    schemaVersion: CAPACITY_EXTENSION_SCHEMA_VERSION,
    extensionId,
    orderId,
    licenseId,
    licenseReference,
    uid: existingExt?.uid || extensionOrder.uid,
    institutionId: existingExt?.institutionId || extensionOrder.institutionId || extensionOrder.uid,
    environment: existingExt?.environment || extensionOrder.environment || 'sandbox',
    baseCapacityAtPurchase: baseCap,
    effectiveCapacityBefore: effBefore,
    additionalCapacity,
    effectiveCapacityAfter: existingExt?.effectiveCapacityAfter ?? (effBefore + additionalCapacity),
    electionAllowanceDelta: 0, // Strict invariant
    snapshotId: existingExt?.snapshotId || extensionOrder.snapshotId || null,
    algorithmVersion: existingExt?.algorithmVersion || extensionOrder.algorithmVersion || 'acl001-adaptive-v1',
    countryCode: existingExt?.countryCode || extensionOrder.countryCode || null,
    displayCurrency: existingExt?.displayCurrency || extensionOrder.displayCurrency || null,
    displayAmountMinor: existingExt?.displayAmountMinor || extensionOrder.displayAmountMinor || null,
    paymentCurrency: existingExt?.paymentCurrency || extensionOrder.paymentCurrency || null,
    paymentAmountMinor: existingExt?.paymentAmountMinor || extensionOrder.paymentAmountMinor || null,
    providerTransactionId: existingExt?.providerTransactionId || extensionOrder.paddleTransactionId || providerTxId || null,
    paymentStatus,
    fulfillmentStatus,
    eligibilityStatus,
    createdAtMs: existingExt?.createdAtMs || extensionOrder.createdAtMs || nowMs,
    createdAt: existingExt?.createdAt || extensionOrder.createdAt || nowIso,
    fulfilledAtMs: eligibilityStatus === EXTENSION_ELIGIBILITY.ELIGIBLE ? (existingExt?.fulfilledAtMs || nowMs) : (existingExt?.fulfilledAtMs || null),
    fulfilledAt: eligibilityStatus === EXTENSION_ELIGIBILITY.ELIGIBLE ? (existingExt?.fulfilledAt || nowIso) : (existingExt?.fulfilledAt || null),
    updatedAtMs: nowMs,
    updatedAt: nowIso,
  };
}

/**
 * Projects a safe, allowlisted customer-facing capacity extension DTO.
 * Zero secrets, raw UIDs, or internal provider payload fields leaked.
 */
export function toPublicExtensionView(ext) {
  if (!ext) return null;
  return {
    extensionId: ext.extensionId,
    orderId: ext.orderId,
    licenseId: ext.licenseId,
    licenseReference: ext.licenseReference || null,
    environment: ext.environment || 'sandbox',
    additionalCapacity: Number(ext.additionalCapacity),
    effectiveCapacityBefore: Number(ext.effectiveCapacityBefore),
    effectiveCapacityAfter: Number(ext.effectiveCapacityAfter),
    electionAllowanceDelta: 0,
    displayCurrency: ext.displayCurrency || null,
    displayAmountMinor: ext.displayAmountMinor || null,
    paymentCurrency: ext.paymentCurrency || null,
    paymentAmountMinor: ext.paymentAmountMinor || null,
    paymentStatus: ext.paymentStatus,
    fulfillmentStatus: ext.fulfillmentStatus,
    eligibilityStatus: ext.eligibilityStatus,
    createdAt: ext.createdAt || null,
    fulfilledAt: ext.fulfilledAt || null,
    updatedAt: ext.updatedAt || null,
  };
}
