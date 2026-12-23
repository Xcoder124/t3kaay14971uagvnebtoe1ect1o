// E-Boto Payment & Entitlement State Machine (PAY-ENG-FINAL-001)
// Implements orthogonal state tuple: S_o = (orderStatus, P_o, A_o, B_o, D_o, R_o)
// where:
//   orderStatus = order lifecycle (CREATED | CHECKOUT_READY | CHECKOUT_PENDING | EXPIRED | COMPLETED | CANCELED)
//   P_o         = financial / payment status
//   A_o         = commercial access / entitlement status
//   B_o         = election binding status (UNBOUND | BOUND | FROZEN)
//   D_o         = adjustment / dispute status
//   R_o         = checkout recovery / review status
//
// Guarantees:
//   - Idempotent projection: F(F(S, e), e) = F(S, e)
//   - Version-aware monotonicity: stale provider snapshots cannot overwrite newer refund/chargeback states
//   - Pending refunds keep access active with a review notice until approved or escalated (7d)
//   - Partial refund revocation threshold is owner-controlled (null = never auto-revoke without approval)
//   - Chargeback reversal re-evaluates all active disputes/holds before restoring access

export const ORDER_STATES = Object.freeze({
  CREATED: 'CREATED',
  CHECKOUT_PENDING: 'CHECKOUT_PENDING',
  CHECKOUT_READY: 'CHECKOUT_READY',
  EXPIRED: 'EXPIRED',
  COMPLETED: 'COMPLETED',
  CANCELED: 'CANCELED',
  FREE_PENDING_REVIEW: 'FREE_PENDING_REVIEW',
});

export const PAYMENT_STATES = Object.freeze({
  UNPAID: 'UNPAID',
  PROCESSING: 'PROCESSING',
  PAID: 'PAID',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
  REFUNDED: 'REFUNDED',
  DISPUTED: 'DISPUTED',
  CHARGEBACK: 'CHARGEBACK',
  FAILED: 'FAILED',
  CANCELED: 'CANCELED',
  UNKNOWN: 'UNKNOWN',
});

export const ACCESS_STATES = Object.freeze({
  NOT_ISSUED: 'NOT_ISSUED',
  PAYMENT_REVIEW: 'PAYMENT_REVIEW',
  AVAILABLE: 'AVAILABLE',
  BOUND: 'BOUND',
  SUSPENDED: 'SUSPENDED',
  REVOKED: 'REVOKED',
});

export const BINDING_STATES = Object.freeze({
  UNBOUND: 'UNBOUND',
  BOUND: 'BOUND',
  FROZEN: 'FROZEN', // Frozen during dispute/review without erasing historical link or election data
});

export const DISPUTE_STATES = Object.freeze({
  NONE: 'NONE',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUND_PARTIAL: 'REFUND_PARTIAL',
  REFUND_FULL: 'REFUND_FULL',
  CHARGEBACK_WARNING: 'CHARGEBACK_WARNING',
  CHARGEBACK_ACTIVE: 'CHARGEBACK_ACTIVE',
  CHARGEBACK_REVERSED: 'CHARGEBACK_REVERSED',
});

export const REVIEW_STATES = Object.freeze({
  NONE: 'NONE',
  COUNTRY_MISMATCH: 'COUNTRY_MISMATCH',
  COUNTRY_MISSING: 'COUNTRY_MISSING',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  DUPLICATE_CAPTURE: 'DUPLICATE_CAPTURE',
  REFUND_PENDING_APPROVAL: 'REFUND_PENDING_APPROVAL',
  REFUND_PENDING_ESCALATED: 'REFUND_PENDING_ESCALATED',
  PARTIAL_REFUND_REVIEW: 'PARTIAL_REFUND_REVIEW',
  CHARGEBACK_WARNING: 'CHARGEBACK_WARNING',
  CHARGEBACK_ACTIVE: 'CHARGEBACK_ACTIVE',
  CHECKOUT_RECONCILIATION_REQUIRED: 'CHECKOUT_RECONCILIATION_REQUIRED',
  PROVIDER_METADATA_MISMATCH: 'PROVIDER_METADATA_MISMATCH',
  SECURITY_HOLD: 'SECURITY_HOLD',
});

/**
 * Summarizes Paddle adjustment records strictly in the transaction's native currency using BigInt minor units.
 * Deduplicates deterministically by adjustment ID.
 */
export function summarizeAdjustments(adjustments = [], currency, { nowMs = Date.now(), pendingEscalationMs = 7 * 86_400_000 } = {}) {
  let approvedRefundMinor = 0n;
  let approvedCreditMinor = 0n;
  let approvedChargebackMinor = 0n;
  let reversedChargebackMinor = 0n;
  let reversedCreditMinor = 0n;
  let hasPendingRefund = false;
  let pendingRefundEscalated = false;
  let hasActiveChargebackWarning = false;
  let hasAnyChargebackReversal = false;
  let warningCount = 0;
  let warningReversedCount = 0;
  let maxUpdatedAtMs = 0;
  let rejectedRefundCount = 0;

  const seenIds = new Set();
  const normalizedIds = [];
  for (const adj of adjustments) {
    if (!adj || typeof adj !== 'object') continue;
    const id = String(adj.id || '').trim();
    if (id && seenIds.has(id)) continue;
    if (id) {
      seenIds.add(id);
      normalizedIds.push(id);
    }

    const updatedMs = Date.parse(String(adj.updated_at || adj.created_at || ''));
    if (Number.isFinite(updatedMs) && updatedMs > maxUpdatedAtMs) {
      maxUpdatedAtMs = updatedMs;
    }

    const adjCurrency = String(adj.currency_code || currency || '').toUpperCase();
    if (currency && adjCurrency && adjCurrency !== String(currency).toUpperCase()) {
      continue;
    }
    const rawTotal = String(adj.totals?.total ?? adj.payout_totals?.total ?? '0');
    const parsedTotal = /^-?\d+$/.test(rawTotal) ? BigInt(rawTotal) : 0n;
    const totalMinor = parsedTotal < 0n ? -parsedTotal : parsedTotal;
    const status = String(adj.status || '').toLowerCase();
    const action = String(adj.action || '').toLowerCase();

    if (status === 'rejected' && (action === 'refund' || action === 'credit')) {
      rejectedRefundCount += 1;
      continue;
    }

    if (status === 'pending_approval' && (action === 'refund' || action === 'credit')) {
      hasPendingRefund = true;
      const createdMs = Date.parse(String(adj.created_at || adj.updated_at || ''));
      if (Number.isFinite(createdMs) && nowMs - createdMs >= pendingEscalationMs) {
        pendingRefundEscalated = true;
      }
    }
    if (action === 'chargeback_warning' && status !== 'rejected') {
      warningCount += 1;
    }
    if (action === 'chargeback_warning_reverse' && status === 'approved') {
      warningReversedCount += 1;
    }
    if (status === 'approved') {
      if (action === 'refund') approvedRefundMinor += totalMinor;
      else if (action === 'credit') approvedCreditMinor += totalMinor;
      else if (action === 'chargeback') approvedChargebackMinor += totalMinor;
      else if (action === 'chargeback_reverse') {
        reversedChargebackMinor += totalMinor;
        hasAnyChargebackReversal = true;
      } else if (action === 'credit_reverse') {
        reversedCreditMinor += totalMinor;
      }
    }
  }

  hasActiveChargebackWarning = warningCount > warningReversedCount;
  const netChargebackMinor = approvedChargebackMinor > reversedChargebackMinor
    ? approvedChargebackMinor - reversedChargebackMinor
    : 0n;
  const netCreditMinor = approvedCreditMinor > reversedCreditMinor
    ? approvedCreditMinor - reversedCreditMinor
    : 0n;

  const adjustmentVersionKey = normalizedIds.sort().join('|') + `@${maxUpdatedAtMs}`;

  return {
    approvedRefundMinor,
    approvedCreditMinor,
    approvedChargebackMinor,
    reversedChargebackMinor,
    netChargebackMinor,
    netCreditMinor,
    totalClawbackMinor: approvedRefundMinor + netCreditMinor + netChargebackMinor,
    hasPendingRefund,
    pendingRefundEscalated,
    hasActiveChargebackWarning,
    hasAnyChargebackReversal,
    rejectedRefundCount,
    maxUpdatedAtMs,
    adjustmentCount: seenIds.size,
    adjustmentVersionKey,
  };
}

/**
 * Version-aware guard preventing stale provider snapshots from overwriting newer payment or adjustment states.
 */
export function shouldApplyProjection({
  existingOrder,
  incomingTxUpdatedAtMs = 0,
  incomingAdjUpdatedAtMs = 0,
  incomingAdjCount = 0,
  incomingP_o,
}) {
  if (!existingOrder) return { apply: true, reason: 'new_order' };
  const prevTxMs = Number(existingOrder.lastProviderTxUpdatedAtMs || 0);
  const prevAdjMs = Number(existingOrder.lastAdjustmentUpdatedAtMs || 0);
  const prevAdjCount = Number(existingOrder.lastAdjustmentCount || 0);

  // Never allow a strictly older transaction timestamp with no newer adjustment state to regress a projection.
  const txIsOlder = incomingTxUpdatedAtMs > 0 && prevTxMs > 0 && incomingTxUpdatedAtMs < prevTxMs;
  const adjIsOlder = incomingAdjUpdatedAtMs > 0 && prevAdjMs > 0 && incomingAdjUpdatedAtMs < prevAdjMs;
  const adjRegressed = prevAdjCount > 0 && incomingAdjCount < prevAdjCount;

  if (adjRegressed) {
    return { apply: false, reason: 'stale_adjustment_history_smaller' };
  }
  if (adjIsOlder) {
    return { apply: false, reason: 'stale_adjustment_timestamp' };
  }
  if (txIsOlder && incomingAdjUpdatedAtMs <= prevAdjMs && incomingAdjCount <= prevAdjCount) {
    return { apply: false, reason: 'stale_transaction_timestamp' };
  }

  // Defensive terminal-state guard: never allow an unpaid/processing/paid snapshot with fewer adjustments
  // to overwrite a confirmed REFUNDED or CHARGEBACK state unless a newer adjustment explicitly reversed it.
  const prevPo = existingOrder.P_o;
  if ((prevPo === PAYMENT_STATES.REFUNDED || prevPo === PAYMENT_STATES.CHARGEBACK)
    && (incomingP_o === PAYMENT_STATES.PAID || incomingP_o === PAYMENT_STATES.PROCESSING || incomingP_o === PAYMENT_STATES.UNPAID)) {
    if (incomingAdjUpdatedAtMs <= prevAdjMs) {
      return { apply: false, reason: 'cannot_regress_terminal_financial_state' };
    }
  }

  return { apply: true, reason: 'fresh_or_newer_projection' };
}

/**
 * Deterministic Projection Function:
 * Computes S_o = (orderStatus, P_o, A_o, B_o, D_o, R_o) from authoritative provider transaction + full adjustments.
 */
export function projectPurchaseState({
  txStatus,
  grandTotalMinor,
  currency,
  adjustments = [],
  duplicateCaptureDetected = false,
  countryMismatch = false,
  countryMissing = false,
  amountMismatch = false,
  metadataMismatch = false,
  securityHold = false,
  checkoutReconciliationRequired = false,
  existingBinding = null, // { electionId }
  partialRefundRevokeBps = null, // Owner-controlled threshold (1..10000); null = never auto-revoke partial refund
  nowMs = Date.now(),
  pendingEscalationMs = 7 * 86_400_000,
}) {
  const normalizedTx = String(txStatus || '').toLowerCase();
  const grossStr = String(grandTotalMinor ?? '0');
  const grossMinor = /^\d+$/.test(grossStr) ? BigInt(grossStr) : 0n;
  const adjSummary = summarizeAdjustments(adjustments, currency, { nowMs, pendingEscalationMs });

  let orderStatus = ORDER_STATES.CREATED;
  let P_o = PAYMENT_STATES.UNKNOWN;
  let A_o = ACCESS_STATES.NOT_ISSUED;
  let B_o = existingBinding?.electionId ? BINDING_STATES.BOUND : BINDING_STATES.UNBOUND;
  let D_o = DISPUTE_STATES.NONE;
  let R_o = REVIEW_STATES.NONE;

  // 1. Project Financial Status P_o & Order Lifecycle
  if (!normalizedTx) {
    P_o = checkoutReconciliationRequired ? PAYMENT_STATES.UNKNOWN : PAYMENT_STATES.UNPAID;
    orderStatus = checkoutReconciliationRequired ? ORDER_STATES.CHECKOUT_PENDING : ORDER_STATES.CREATED;
  } else if (normalizedTx === 'draft' || normalizedTx === 'ready') {
    P_o = PAYMENT_STATES.UNPAID;
    orderStatus = ORDER_STATES.CHECKOUT_READY;
  } else if (normalizedTx === 'billed' || normalizedTx === 'paid' || normalizedTx === 'past_due') {
    P_o = PAYMENT_STATES.PROCESSING;
    orderStatus = ORDER_STATES.CHECKOUT_READY;
  } else if (normalizedTx === 'canceled') {
    P_o = PAYMENT_STATES.CANCELED;
    orderStatus = ORDER_STATES.CANCELED;
  } else if (normalizedTx === 'completed') {
    orderStatus = ORDER_STATES.COMPLETED;
    if (adjSummary.netChargebackMinor > 0n) {
      P_o = PAYMENT_STATES.CHARGEBACK;
    } else if (adjSummary.hasActiveChargebackWarning) {
      P_o = PAYMENT_STATES.DISPUTED;
    } else if (grossMinor > 0n && adjSummary.totalClawbackMinor >= grossMinor) {
      P_o = PAYMENT_STATES.REFUNDED;
    } else if (adjSummary.totalClawbackMinor > 0n) {
      P_o = PAYMENT_STATES.PARTIALLY_REFUNDED;
    } else {
      P_o = PAYMENT_STATES.PAID;
    }
  } else {
    P_o = PAYMENT_STATES.UNKNOWN;
    orderStatus = ORDER_STATES.CHECKOUT_PENDING;
  }

  // 2. Project Dispute / Adjustment Dimension D_o
  if (adjSummary.netChargebackMinor > 0n) {
    D_o = DISPUTE_STATES.CHARGEBACK_ACTIVE;
  } else if (adjSummary.hasActiveChargebackWarning) {
    D_o = DISPUTE_STATES.CHARGEBACK_WARNING;
  } else if (grossMinor > 0n && adjSummary.totalClawbackMinor >= grossMinor) {
    D_o = DISPUTE_STATES.REFUND_FULL;
  } else if (adjSummary.totalClawbackMinor > 0n) {
    D_o = DISPUTE_STATES.REFUND_PARTIAL;
  } else if (adjSummary.hasPendingRefund) {
    D_o = DISPUTE_STATES.REFUND_PENDING;
  } else if (adjSummary.hasAnyChargebackReversal) {
    D_o = DISPUTE_STATES.CHARGEBACK_REVERSED;
  } else {
    D_o = DISPUTE_STATES.NONE;
  }

  // Check owner-configured partial refund revocation threshold (bps = 1/100 of 1%)
  const partialRefundExceedsThreshold = (
    partialRefundRevokeBps !== null
    && Number.isInteger(partialRefundRevokeBps)
    && grossMinor > 0n
    && P_o === PAYMENT_STATES.PARTIALLY_REFUNDED
    && (adjSummary.totalClawbackMinor * 10000n) >= (grossMinor * BigInt(partialRefundRevokeBps))
  );

  // 3. Determine Review / Reconciliation Flag R_o (highest severity wins)
  if (securityHold) {
    R_o = REVIEW_STATES.SECURITY_HOLD;
  } else if (duplicateCaptureDetected) {
    R_o = REVIEW_STATES.DUPLICATE_CAPTURE;
  } else if (adjSummary.netChargebackMinor > 0n) {
    R_o = REVIEW_STATES.CHARGEBACK_ACTIVE;
  } else if (adjSummary.hasActiveChargebackWarning) {
    R_o = REVIEW_STATES.CHARGEBACK_WARNING;
  } else if (countryMissing) {
    R_o = REVIEW_STATES.COUNTRY_MISSING;
  } else if (countryMismatch) {
    R_o = REVIEW_STATES.COUNTRY_MISMATCH;
  } else if (amountMismatch) {
    R_o = REVIEW_STATES.AMOUNT_MISMATCH;
  } else if (metadataMismatch) {
    R_o = REVIEW_STATES.PROVIDER_METADATA_MISMATCH;
  } else if (adjSummary.pendingRefundEscalated) {
    R_o = REVIEW_STATES.REFUND_PENDING_ESCALATED;
  } else if (adjSummary.hasPendingRefund) {
    R_o = REVIEW_STATES.REFUND_PENDING_APPROVAL;
  } else if (partialRefundExceedsThreshold) {
    R_o = REVIEW_STATES.PARTIAL_REFUND_REVIEW;
  } else if (checkoutReconciliationRequired) {
    R_o = REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED;
  } else {
    R_o = REVIEW_STATES.NONE;
  }

  // 4. Project Commercial Access A_o and Binding Freeze B_o
  if (P_o === PAYMENT_STATES.CHARGEBACK || P_o === PAYMENT_STATES.REFUNDED) {
    A_o = ACCESS_STATES.REVOKED;
    if (existingBinding?.electionId) B_o = BINDING_STATES.FROZEN;
  } else if (P_o === PAYMENT_STATES.DISPUTED || securityHold) {
    A_o = ACCESS_STATES.SUSPENDED;
    if (existingBinding?.electionId) B_o = BINDING_STATES.FROZEN;
  } else if (P_o === PAYMENT_STATES.PAID || P_o === PAYMENT_STATES.PARTIALLY_REFUNDED) {
    if (countryMissing || countryMismatch || amountMismatch || metadataMismatch || duplicateCaptureDetected) {
      A_o = ACCESS_STATES.PAYMENT_REVIEW;
      if (existingBinding?.electionId) B_o = BINDING_STATES.FROZEN;
    } else if (partialRefundExceedsThreshold) {
      A_o = ACCESS_STATES.SUSPENDED;
      if (existingBinding?.electionId) B_o = BINDING_STATES.FROZEN;
    } else {
      // Pending refund keeps access active with notice (R_o = REFUND_PENDING_APPROVAL).
      // Chargeback reversal restores access ONLY when no active hold/chargeback/full refund remains!
      A_o = existingBinding?.electionId ? ACCESS_STATES.BOUND : ACCESS_STATES.AVAILABLE;
      B_o = existingBinding?.electionId ? BINDING_STATES.BOUND : BINDING_STATES.UNBOUND;
    }
  } else {
    A_o = ACCESS_STATES.NOT_ISSUED;
  }

  const netCapturedMinor = (
    P_o === PAYMENT_STATES.UNPAID
    || P_o === PAYMENT_STATES.PROCESSING
    || P_o === PAYMENT_STATES.CANCELED
    || P_o === PAYMENT_STATES.FAILED
  )
    ? 0n
    : (grossMinor > adjSummary.totalClawbackMinor ? grossMinor - adjSummary.totalClawbackMinor : 0n);

  return {
    orderStatus,
    P_o,
    A_o,
    B_o,
    D_o,
    R_o,
    adjustmentMeta: {
      maxUpdatedAtMs: adjSummary.maxUpdatedAtMs,
      adjustmentCount: adjSummary.adjustmentCount,
      adjustmentVersionKey: adjSummary.adjustmentVersionKey,
      pendingRefundEscalated: adjSummary.pendingRefundEscalated,
    },
    financial: {
      currency: String(currency || '').toUpperCase(),
      grossMinor: grossMinor.toString(),
      approvedRefundMinor: adjSummary.approvedRefundMinor.toString(),
      netCreditMinor: adjSummary.netCreditMinor.toString(),
      netChargebackMinor: adjSummary.netChargebackMinor.toString(),
      netCapturedMinor: netCapturedMinor.toString(),
      hasPendingRefund: adjSummary.hasPendingRefund,
      hasActiveChargebackWarning: adjSummary.hasActiveChargebackWarning,
      partialRefundExceedsThreshold,
    },
    customerMessage: toCustomerTruthfulMessage({ P_o, A_o, R_o }),
  };
}

export function toCustomerTruthfulMessage({ P_o, A_o, R_o }) {
  if (R_o === REVIEW_STATES.SECURITY_HOLD) {
    return { code: 'SECURITY_HOLD', text: 'This purchase is temporarily held for security review. Election data remains safely preserved.' };
  }
  if (R_o === REVIEW_STATES.DUPLICATE_CAPTURE) {
    return { code: 'PAYMENT_RECEIVED_UNDER_REVIEW', text: 'Your payment was captured and our team is reviewing a duplicate charge signal before unlocking access. Do not pay again.' };
  }
  if (R_o === REVIEW_STATES.COUNTRY_MISSING || R_o === REVIEW_STATES.COUNTRY_MISMATCH) {
    return { code: 'CAPTURED_UNDER_REVIEW', text: 'Your payment was received and recorded. Billing-country verification is in progress before access unlocks.' };
  }
  if (R_o === REVIEW_STATES.REFUND_PENDING_APPROVAL || R_o === REVIEW_STATES.REFUND_PENDING_ESCALATED) {
    return { code: 'REFUND_PENDING_NOTICE', text: 'A refund request is pending review. Your current access remains active until the refund is finalized.' };
  }
  if (P_o === PAYMENT_STATES.PAID && A_o === ACCESS_STATES.AVAILABLE) {
    return { code: 'READY_TO_BIND', text: 'Payment verified. Your institutional election license has been added to your account.' };
  }
  if (P_o === PAYMENT_STATES.PAID && A_o === ACCESS_STATES.BOUND) {
    return { code: 'ACTIVE_BOUND', text: 'Payment verified. This institutional election license is active and assigned to an election.' };
  }
  if (P_o === PAYMENT_STATES.PAID && A_o === ACCESS_STATES.PAYMENT_REVIEW) {
    return { code: 'CAPTURED_UNDER_REVIEW', text: 'Your payment was received and recorded, and is under verification. Access will unlock once verification finishes.' };
  }
  if (P_o === PAYMENT_STATES.PARTIALLY_REFUNDED && A_o !== ACCESS_STATES.REVOKED) {
    return { code: 'PARTIALLY_REFUNDED_ACTIVE', text: 'A partial refund was processed on this purchase. Your license status reflects the adjusted order.' };
  }
  if (P_o === PAYMENT_STATES.REFUNDED) {
    return { code: 'REFUNDED', text: 'This purchase has been refunded. License access is revoked while historical records remain preserved.' };
  }
  if (P_o === PAYMENT_STATES.CHARGEBACK) {
    return { code: 'CHARGEBACK_REVOKED', text: 'Access is revoked due to a completed payment dispute (chargeback). Contact support if this was unexpected.' };
  }
  if (P_o === PAYMENT_STATES.DISPUTED || A_o === ACCESS_STATES.SUSPENDED) {
    return { code: 'ACCESS_SUSPENDED_PENDING_REVIEW', text: 'Access is temporarily paused while a refund or dispute update is finalized.' };
  }
  if (P_o === PAYMENT_STATES.PROCESSING) {
    return { code: 'PAYMENT_PROCESSING', text: 'Payment is processing with the payment provider. You can safely close this page and check back later on any device.' };
  }
  if (R_o === REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED) {
    return { code: 'VERIFYING_CHECKOUT', text: 'We are checking whether your checkout session was created. Do not retry payment yet; refresh shortly.' };
  }
  if (P_o === PAYMENT_STATES.CANCELED) {
    return { code: 'CHECKOUT_CANCELED', text: 'This checkout session was canceled and no payment was completed.' };
  }
  return { code: 'AWAITING_PAYMENT', text: 'Ready to complete checkout.' };
}

export function canBindEntitlement(entitlement, targetElectionId) {
  if (!entitlement) return { ok: false, reason: 'entitlement_not_found' };
  if (!targetElectionId) return { ok: false, reason: 'election_id_required' };
  if (entitlement.A_o === ACCESS_STATES.BOUND && entitlement.boundElectionId === targetElectionId) {
    return { ok: true, idempotent: true, reason: 'already_bound_to_same_election' };
  }
  if (entitlement.A_o === ACCESS_STATES.BOUND && entitlement.boundElectionId !== targetElectionId) {
    return { ok: false, reason: 'entitlement_already_bound_to_other_election' };
  }
  if (entitlement.A_o !== ACCESS_STATES.AVAILABLE) {
    return { ok: false, reason: `entitlement_not_available:${entitlement.A_o}` };
  }
  return { ok: true, idempotent: false, reason: 'eligible_to_bind' };
}

export function canReserveVoterCapacity(entitlement, currentRegisteredCount, additionalCount = 1) {
  if (!entitlement) return { ok: false, reason: 'entitlement_not_found' };
  if (entitlement.A_o !== ACCESS_STATES.BOUND && entitlement.A_o !== ACCESS_STATES.AVAILABLE) {
    return { ok: false, reason: `entitlement_access_not_active:${entitlement.A_o}` };
  }
  const current = Number(currentRegisteredCount);
  const add = Number(additionalCount);
  const max = Number(entitlement.maxRegisteredVoters);
  if (!Number.isInteger(current) || current < 0 || !Number.isInteger(add) || add <= 0 || !Number.isInteger(max) || max < 0) {
    return { ok: false, reason: 'invalid_capacity_inputs' };
  }
  if (current + add > max) {
    return { ok: false, reason: 'voter_capacity_exceeded', current, requested: add, max };
  }
  return { ok: true, nextCount: current + add, remaining: max - (current + add) };
}
