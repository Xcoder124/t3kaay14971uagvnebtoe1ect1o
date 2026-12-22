// E-Boto Versioned Commercial Policy Schema (PAY-ENG-FINAL-002 / F002-G)
// Consolidates owner-controlled commercial policies into a single validated,
// versioned model. Unresolved policies remain null/explicitly unapproved and
// block production activation without inventing commercial terms.

export const DEFAULT_POLICY_VERSION = 'policy-v2-dev';

const ALLOWED_ENFORCEMENT_MODES = new Set(['off', 'audit', 'enforce']);
const ALLOWED_DUPLICATE_MODES = new Set(['manual_review', 'auto_refund_disabled', 'auto_refund_enabled']);
const ALLOWED_COUNTRY_MISMATCH_MODES = new Set(['review_hold', 'auto_refund_if_underpaid', 'allow_if_overpaid']);
const ALLOWED_ACTIVE_ELECTION_MODES = new Set(['preserve_and_flag', 'block_new_voters_only', 'suspend_admin_writes']);
const ALLOWED_LEGACY_MODES = new Set(['unconfigured', 'grandfather_existing', 'require_migration']);
const ALLOWED_CAPACITY_RELEASE_MODES = new Set(['unconfigured', 'no_release', 'release_on_delete']);

function parseOptionalBps(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 10000) {
    throw new Error('POLICY_INVALID_PARTIAL_REFUND_BPS');
  }
  return n;
}

function parseOptionalRegions(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const list = String(raw)
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (!list.length) return null;
  for (const code of list) {
    if (!/^[A-Z]{2}$/.test(code)) throw new Error('POLICY_INVALID_REGION_CODE');
  }
  return [...new Set(list)].sort();
}

function parseRetentionDays(raw, fallback = 14) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 3650) {
    throw new Error('POLICY_INVALID_RETENTION_DAYS');
  }
  return n;
}

/**
 * Build and validate the effective commercial policy from Worker env bindings.
 * Preserves safe development defaults without inventing owner-approved terms.
 */
export function loadCommercialPolicy(env = {}) {
  const version = String(env.BILLING_POLICY_VERSION || DEFAULT_POLICY_VERSION).trim();
  if (!/^[a-zA-Z0-9._-]{3,64}$/.test(version)) {
    throw new Error('POLICY_INVALID_VERSION');
  }

  const enforcementMode = String(env.BILLING_ENFORCEMENT_MODE || 'audit').trim().toLowerCase();
  if (!ALLOWED_ENFORCEMENT_MODES.has(enforcementMode)) {
    throw new Error('POLICY_INVALID_ENFORCEMENT_MODE');
  }

  const partialRefundRevokeBps = parseOptionalBps(env.PARTIAL_REFUND_REVOKE_THRESHOLD_BPS);
  const duplicatePaymentMode = String(env.BILLING_DUPLICATE_PAYMENT_MODE || 'manual_review').trim().toLowerCase();
  if (!ALLOWED_DUPLICATE_MODES.has(duplicatePaymentMode)) {
    throw new Error('POLICY_INVALID_DUPLICATE_MODE');
  }

  const countryMismatchMode = String(env.BILLING_COUNTRY_MISMATCH_MODE || 'review_hold').trim().toLowerCase();
  if (!ALLOWED_COUNTRY_MISMATCH_MODES.has(countryMismatchMode)) {
    throw new Error('POLICY_INVALID_COUNTRY_MISMATCH_MODE');
  }

  const activeElectionDisputeMode = String(env.BILLING_ACTIVE_ELECTION_DISPUTE_MODE || 'preserve_and_flag').trim().toLowerCase();
  if (!ALLOWED_ACTIVE_ELECTION_MODES.has(activeElectionDisputeMode)) {
    throw new Error('POLICY_INVALID_ACTIVE_ELECTION_MODE');
  }

  const legacyInstitutionMode = String(env.BILLING_LEGACY_INSTITUTION_MODE || 'unconfigured').trim().toLowerCase();
  if (!ALLOWED_LEGACY_MODES.has(legacyInstitutionMode)) {
    throw new Error('POLICY_INVALID_LEGACY_MODE');
  }

  const capacityReleaseMode = String(env.BILLING_CAPACITY_RELEASE_MODE || 'unconfigured').trim().toLowerCase();
  if (!ALLOWED_CAPACITY_RELEASE_MODES.has(capacityReleaseMode)) {
    throw new Error('POLICY_INVALID_CAPACITY_RELEASE_MODE');
  }

  const rolloutRegions = parseOptionalRegions(env.BILLING_ROLLOUT_REGIONS);
  const rawPayloadRetentionDays = parseRetentionDays(env.BILLING_RAW_PAYLOAD_RETENTION_DAYS, 14);
  const financialRecordRetentionYears = env.BILLING_FINANCIAL_RETENTION_YEARS
    ? Number(env.BILLING_FINANCIAL_RETENTION_YEARS)
    : null;
  if (financialRecordRetentionYears !== null && (!Number.isInteger(financialRecordRetentionYears) || financialRecordRetentionYears < 1 || financialRecordRetentionYears > 20)) {
    throw new Error('POLICY_INVALID_FINANCIAL_RETENTION');
  }

  // Contradiction check: auto-refund cannot be enabled without explicit live approval flag
  if (duplicatePaymentMode === 'auto_refund_enabled' && String(env.BILLING_AUTO_REFUND_APPROVED || '').toLowerCase() !== 'true') {
    throw new Error('POLICY_AUTO_REFUND_REQUIRES_APPROVAL');
  }

  // Election data preservation is a non-negotiable invariant across all policies
  const preserveElectionData = true;

  const missingProductionApprovals = [];
  if (partialRefundRevokeBps === null) missingProductionApprovals.push('PARTIAL_REFUND_REVOKE_THRESHOLD_BPS');
  if (legacyInstitutionMode === 'unconfigured') missingProductionApprovals.push('BILLING_LEGACY_INSTITUTION_MODE');
  if (capacityReleaseMode === 'unconfigured') missingProductionApprovals.push('BILLING_CAPACITY_RELEASE_MODE');
  if (rolloutRegions === null) missingProductionApprovals.push('BILLING_ROLLOUT_REGIONS');
  if (financialRecordRetentionYears === null) missingProductionApprovals.push('BILLING_FINANCIAL_RETENTION_YEARS');
  if (enforcementMode !== 'enforce') missingProductionApprovals.push('BILLING_ENFORCEMENT_MODE=enforce');

  return {
    version,
    enforcementMode,
    partialRefundRevokeBps,
    duplicatePaymentMode,
    countryMismatchMode,
    activeElectionDisputeMode,
    legacyInstitutionMode,
    capacityReleaseMode,
    rolloutRegions,
    rawPayloadRetentionDays,
    financialRecordRetentionYears,
    preserveElectionData,
    productionApproved: missingProductionApprovals.length === 0,
    missingProductionApprovals,
  };
}

/**
 * Evaluate whether a country is eligible under the configured rollout policy.
 * When rolloutRegions is null (dev/sandbox), all countries are permitted.
 */
export function isRegionEligible(policy, countryCode, { isLive = false } = {}) {
  const cc = String(countryCode || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return false;
  if (!policy?.rolloutRegions) return !isLive;
  return policy.rolloutRegions.includes(cc);
}
