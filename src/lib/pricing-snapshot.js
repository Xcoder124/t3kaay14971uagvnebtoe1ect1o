// E-Boto Authoritative Pricing Snapshot Builder (PAY-ENG-FINAL-001)
// Single versioned source of truth using exact BigInt arithmetic for final monetary values.
// Separates snapshot freshness (48h FX / 180d PPP) from customer quote validity (15m).

import {
  assertMeetsPaddleMinimum,
  convertMinorUnitsExact,
  divRoundHalfAwayFromZero,
  getMinorUnitExponent,
  isPaddleSupportedCurrency,
  normalizeCurrency,
  parseDecimalToRational,
} from './payment-currency.js';
import { PRICING_VERSION } from './regional-pricing.js';

export const PRICING_ALGORITHM_VERSION = PRICING_VERSION; // Single unified label: 'pay003-guide-v2'
export const DEFAULT_FX_MAX_AGE_MS = 48 * 60 * 60 * 1000;        // 48h snapshot FX freshness
export const DEFAULT_PPP_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000; // 180d IMF PPP annual freshness
export const DEFAULT_QUOTE_TTL_MS = 15 * 60 * 1000;              // 15m customer quote TTL
export const DEFAULT_END_TO_END_BUDGET_MS = 5000;
export const DEFAULT_FX_ANOMALY_THRESHOLD = 0.25;                // 25% max relative jump

export const BASE_PHP_PLANS = Object.freeze([
  Object.freeze({ tier: 1, key: 'essential', maxRegisteredVoters: 1000, basePhpMinor: '24900' }),
  Object.freeze({ tier: 2, key: 'standard', maxRegisteredVoters: 3500, basePhpMinor: '49900' }),
  Object.freeze({ tier: 3, key: 'professional', maxRegisteredVoters: 7000, basePhpMinor: '99900' }),
  Object.freeze({ tier: 4, key: 'institutional', maxRegisteredVoters: 15000, basePhpMinor: '199900' }),
]);

export function remainingBudgetMs(deadlineMs, nowMs = Date.now(), minReserveMs = 0) {
  return Math.max(0, Math.floor(deadlineMs - nowMs - minReserveMs));
}

export function createDeadlineBudget(budgetMs = DEFAULT_END_TO_END_BUDGET_MS, startMs = Date.now()) {
  const deadlineMs = startMs + budgetMs;
  return {
    startMs,
    budgetMs,
    deadlineMs,
    remaining: (nowMs = Date.now(), reserveMs = 0) => remainingBudgetMs(deadlineMs, nowMs, reserveMs),
    isExpired: (nowMs = Date.now()) => nowMs >= deadlineMs,
  };
}

/**
 * MATH-01..06: Bounded PPP factor in [1.0, 3.0].
 * R(c) = PPP(c) / PPP(PH) / FX(PHP->c), M(c) = min(3, max(1, sqrt(R(c))))
 */
export function computePppFactor({ localPpp, phPpp, phpToLocalRate }) {
  const lp = Number(localPpp);
  const pp = Number(phPpp);
  const r = Number(phpToLocalRate);
  if (!Number.isFinite(lp) || !Number.isFinite(pp) || !Number.isFinite(r) || lp <= 0 || pp <= 0 || r <= 0) {
    return 1;
  }
  const ratio = (lp / pp) / r;
  if (!Number.isFinite(ratio) || ratio <= 0) return 1;
  return Math.min(3, Math.max(1, Math.sqrt(ratio)));
}

/**
 * Pure BigInt retail rounding in minor units (prefers 9-ending within 5% of raw amount).
 * Zero floating-point arithmetic in the final monetary amount.
 */
export function retailRoundMinorBigInt(rawMinor, decimals) {
  const val = rawMinor < 0n ? 0n : rawMinor;
  if (val === 0n) return 0n;
  const unit = 10n ** BigInt(decimals);
  // Convert to nearest whole major unit first using BigInt half-up rounding
  const wholeMajor = divRoundHalfAwayFromZero(val, unit);
  const clampedMajor = wholeMajor < 1n ? 1n : wholeMajor;

  const step = clampedMajor >= 100000n ? 1000n : clampedMajor >= 10000n ? 100n : 10n;
  // charm = round((clampedMajor + 1) / step) * step - 1
  const roundedBucket = divRoundHalfAwayFromZero(clampedMajor + 1n, step);
  const charmMajor = roundedBucket * step - 1n;

  if (charmMajor > 0n) {
    const diff = charmMajor > clampedMajor ? charmMajor - clampedMajor : clampedMajor - charmMajor;
    // Check |charm - val_major| / val_major <= 5%  <=>  diff * 20 <= val_major (in minor scale)
    const charmMinor = charmMajor * unit;
    const diffMinor = charmMinor > val ? charmMinor - val : val - charmMinor;
    if (diffMinor * 20n <= val) {
      return charmMinor;
    }
    // Also check exact major-unit diff <= 5% if input was already whole
    if (diff * 20n <= clampedMajor && val === clampedMajor * unit) {
      return charmMinor;
    }
  }
  return clampedMajor * unit;
}

/**
 * Checks whether a candidate FX rate jumps excessively vs previous snapshot.
 * Default threshold: 25% relative move.
 */
export function checkFxRateAnomaly(previousRate, candidateRate, maxRelativeJump = DEFAULT_FX_ANOMALY_THRESHOLD) {
  const prev = Number(previousRate);
  const next = Number(candidateRate);
  if (!Number.isFinite(next) || next <= 0) {
    return { ok: false, reason: 'non_positive_or_nan_rate' };
  }
  if (!Number.isFinite(prev) || prev <= 0) {
    return { ok: true, reason: 'no_previous_baseline', relativeJump: null };
  }
  const relativeJump = Math.abs(next - prev) / prev;
  if (relativeJump > maxRelativeJump) {
    return { ok: false, reason: 'excessive_fx_jump', relativeJump, maxRelativeJump };
  }
  return { ok: true, reason: 'within_bounds', relativeJump };
}

/**
 * Cross-checks primary and secondary FX feeds to guard against single-source corruption.
 */
export function checkFxProviderDisagreement(primaryRate, secondaryRate, maxRelativeDiff = 0.05) {
  const p = Number(primaryRate);
  const s = Number(secondaryRate);
  if (!Number.isFinite(p) || p <= 0) return { ok: false, reason: 'invalid_primary_rate' };
  if (!Number.isFinite(s) || s <= 0) return { ok: true, reason: 'secondary_unavailable', relativeDiff: null };
  const relativeDiff = Math.abs(p - s) / Math.min(p, s);
  if (relativeDiff > maxRelativeDiff) {
    return { ok: false, reason: 'provider_disagreement', relativeDiff, maxRelativeDiff };
  }
  return { ok: true, reason: 'providers_agree', relativeDiff };
}

/**
 * Builds an immutable, versioned regional pricing snapshot using exact BigInt math.
 * Enforces Paddle currency support, Paddle minimum amounts, and strict tier monotonicity.
 */
export function buildPricingSnapshot({
  snapshotId,
  environment = null,
  countryCode,
  displayCurrency,
  paymentCurrency,
  phpToDisplayRate,
  displayToPaymentRate = '1',
  fxFetchedAtMs,
  pppFetchedAtMs = null,
  localPpp = null,
  phPpp = null,
  previousPhpToDisplayRate = null,
  secondaryPhpToDisplayRate = null,
  source = 'scheduled_snapshot_job',
  taxMode = 'external',
  nowMs = Date.now(),
  maxFxAgeMs = DEFAULT_FX_MAX_AGE_MS,
  maxPppAgeMs = DEFAULT_PPP_MAX_AGE_MS,
  fxAnomalyThreshold = DEFAULT_FX_ANOMALY_THRESHOLD,
}) {
  const cc = String(countryCode || '').trim().toUpperCase();
  const displayCur = normalizeCurrency(displayCurrency);
  const paymentCur = normalizeCurrency(paymentCurrency);
  if (!/^[A-Z]{2}$/.test(cc)) throw new Error('INVALID_COUNTRY_CODE');
  if (!displayCur || !paymentCur) throw new Error('INVALID_SNAPSHOT_CURRENCY');
  if (!isPaddleSupportedCurrency(paymentCur)) throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');

  const fxAge = nowMs - Number(fxFetchedAtMs);
  if (!Number.isFinite(fxAge) || fxAge < 0 || fxAge > maxFxAgeMs) {
    throw new Error('SNAPSHOT_FX_STALE');
  }
  if (pppFetchedAtMs) {
    const pppAge = nowMs - Number(pppFetchedAtMs);
    if (!Number.isFinite(pppAge) || pppAge < 0 || pppAge > maxPppAgeMs) {
      throw new Error('SNAPSHOT_PPP_STALE');
    }
  }

  if (previousPhpToDisplayRate !== null) {
    const anomaly = checkFxRateAnomaly(previousPhpToDisplayRate, phpToDisplayRate, fxAnomalyThreshold);
    if (!anomaly.ok) throw new Error(`SNAPSHOT_FX_ANOMALY:${anomaly.reason}`);
  }
  if (secondaryPhpToDisplayRate !== null) {
    const agreement = checkFxProviderDisagreement(phpToDisplayRate, secondaryPhpToDisplayRate);
    if (!agreement.ok) throw new Error(`SNAPSHOT_FX_DISAGREEMENT:${agreement.reason}`);
  }

  const hasPpp = Boolean(localPpp && phPpp);
  const factor = hasPpp
    ? computePppFactor({ localPpp, phPpp, phpToLocalRate: phpToDisplayRate })
    : 1;
  // Convert factor to an exact fixed-precision rational (1e6 scale) for BigInt multiplication.
  const { num: factorNum, scale: factorScale } = parseDecimalToRational(factor.toFixed(6));
  const factorDenom = 10n ** BigInt(factorScale);

  const displayDecimals = getMinorUnitExponent(displayCur);
  const paymentDecimals = getMinorUnitExponent(paymentCur);
  const displayUnit = 10n ** BigInt(displayDecimals);

  let prevDisplayMinor = 0n;
  let prevPaymentMinor = 0n;

  const tiers = BASE_PHP_PLANS.map((plan) => {
    const convertedBaseMinor = BigInt(
      convertMinorUnitsExact(plan.basePhpMinor, 'PHP', displayCur, phpToDisplayRate)
    );
    let displayMinor;
    if (displayCur === 'PHP') {
      displayMinor = BigInt(plan.basePhpMinor);
    } else {
      const scaledMinor = divRoundHalfAwayFromZero(convertedBaseMinor * factorNum, factorDenom);
      displayMinor = retailRoundMinorBigInt(scaledMinor, displayDecimals);
    }

    // Strictly increasing paid tiers invariant
    if (displayMinor <= prevDisplayMinor) {
      displayMinor = prevDisplayMinor + displayUnit;
    }
    prevDisplayMinor = displayMinor;

    let paymentMinor = BigInt(
      displayCur === paymentCur
        ? displayMinor.toString()
        : convertMinorUnitsExact(displayMinor.toString(), displayCur, paymentCur, displayToPaymentRate)
    );
    if (paymentMinor <= prevPaymentMinor) {
      paymentMinor = prevPaymentMinor + 1n;
    }
    const minCheck = assertMeetsPaddleMinimum(paymentMinor.toString(), paymentCur);
    if (!minCheck.ok) {
      throw new Error(`SNAPSHOT_BELOW_PADDLE_MINIMUM:${paymentCur}:${paymentMinor.toString()}:${minCheck.minMinor}`);
    }
    prevPaymentMinor = paymentMinor;

    return Object.freeze({
      tier: plan.tier,
      key: plan.key,
      maxRegisteredVoters: plan.maxRegisteredVoters,
      basePhpMinor: plan.basePhpMinor,
      displayCurrency: displayCur,
      displayAmountMinor: displayMinor.toString(),
      displayDecimals,
      paymentCurrency: paymentCur,
      paymentAmountMinor: paymentMinor.toString(),
      paymentDecimals,
      pppFactorApplied: Number(factor.toFixed(6)),
    });
  });

  return Object.freeze({
    snapshotId: String(snapshotId),
    ...(environment ? { environment: String(environment) } : {}),
    countryCode: cc,
    algorithmVersion: PRICING_ALGORITHM_VERSION,
    roundingRule: 'retail_9_ending_within_5pct_monotonic_bigint',
    taxMode,
    source,
    pppApplied: hasPpp,
    displayCurrency: displayCur,
    paymentCurrency: paymentCur,
    phpToDisplayRate: String(phpToDisplayRate),
    displayToPaymentRate: String(displayToPaymentRate),
    fxFetchedAtMs: Number(fxFetchedAtMs),
    pppFetchedAtMs: pppFetchedAtMs ? Number(pppFetchedAtMs) : null,
    publishedAtMs: nowMs,
    expiresAtMs: nowMs + maxFxAgeMs,
    tiers: Object.freeze(tiers),
  });
}

/**
 * HS-ACL-001-HF02: Validates an authoritative pricing snapshot before reuse.
 * Distinguishes missing, environment mismatch, incompatible algorithm/country,
 * expired, and malformed snapshots instead of collapsing everything into SNAPSHOT_NOT_FOUND.
 */
export function validatePricingSnapshot(
  snapshot,
  {
    expectedCountry = null,
    expectedEnvironment = null,
    expectedAlgorithmVersion = PRICING_ALGORITHM_VERSION,
    nowMs = Date.now(),
  } = {}
) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, error: 'SNAPSHOT_NOT_FOUND' };
  }
  if (expectedEnvironment && snapshot.environment && String(snapshot.environment) !== String(expectedEnvironment)) {
    return { ok: false, error: 'SNAPSHOT_ENVIRONMENT_MISMATCH' };
  }
  const id = String(snapshot.snapshotId || '').trim();
  const cc = String(snapshot.countryCode || '').trim().toUpperCase();
  if (!id || !/^[A-Z]{2}$/.test(cc)) {
    return { ok: false, error: 'SNAPSHOT_MALFORMED' };
  }
  if (expectedCountry && cc !== String(expectedCountry).trim().toUpperCase()) {
    return { ok: false, error: 'SNAPSHOT_INCOMPATIBLE' };
  }
  if (expectedAlgorithmVersion && snapshot.algorithmVersion !== expectedAlgorithmVersion) {
    return { ok: false, error: 'SNAPSHOT_INCOMPATIBLE' };
  }
  const pubMs = Number(snapshot.publishedAtMs);
  const expMs = Number(snapshot.expiresAtMs);
  if (!Number.isFinite(pubMs) || !Number.isFinite(expMs) || expMs <= pubMs) {
    return { ok: false, error: 'SNAPSHOT_MALFORMED' };
  }
  if (!normalizeCurrency(snapshot.displayCurrency) || !normalizeCurrency(snapshot.paymentCurrency)) {
    return { ok: false, error: 'SNAPSHOT_MALFORMED' };
  }
  if (!isPaddleSupportedCurrency(snapshot.paymentCurrency)) {
    return { ok: false, error: 'SNAPSHOT_MALFORMED' };
  }
  if (!Array.isArray(snapshot.tiers) || snapshot.tiers.length < 4) {
    return { ok: false, error: 'SNAPSHOT_MALFORMED' };
  }
  let prevDisplay = 0n;
  let prevPayment = 0n;
  for (let i = 0; i < 4; i++) {
    const t = snapshot.tiers[i];
    if (!t || typeof t !== 'object') return { ok: false, error: 'SNAPSHOT_MALFORMED' };
    try {
      const dm = BigInt(String(t.displayAmountMinor ?? ''));
      const pm = BigInt(String(t.paymentAmountMinor ?? ''));
      if (dm <= 0n || pm <= 0n || dm <= prevDisplay || pm <= prevPayment) {
        return { ok: false, error: 'SNAPSHOT_MALFORMED' };
      }
      prevDisplay = dm;
      prevPayment = pm;
    } catch {
      return { ok: false, error: 'SNAPSHOT_MALFORMED' };
    }
  }
  if (nowMs > expMs) {
    return { ok: false, error: 'SNAPSHOT_EXPIRED' };
  }
  return { ok: true };
}
