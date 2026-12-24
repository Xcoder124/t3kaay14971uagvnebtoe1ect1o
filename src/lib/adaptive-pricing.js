// E-Boto Adaptive Capacity Pricing Engine (ACL-001)
// Zero node:crypto dependency — Cloudflare Workers native, exact BigInt rational math.
//
// Commercial model:
//   - Canonical paid anchors imported verbatim from BASE_PHP_PLANS (never duplicated).
//     Essential:     1,000 registered voters = PHP   249.00 (24900 minor)
//     Standard:      3,500 registered voters = PHP   499.00 (49900 minor)
//     Professional:  7,000 registered voters = PHP   999.00 (99900 minor)
//     Institutional: 15,000 registered voters = PHP 1,999.00 (199900 minor)
//   - Enterprise (> 15,000 registered voters) requires a custom quote; never extrapolated.
//   - Piecewise linear interpolation between canonical paid anchors preserves every
//     anchor price exactly (zero anchor drift) and guarantees strict monotonicity and
//     non-arbitrage across incremental extensions.
//   - Single-application FX + bounded PPP factor [1.0, 3.0] reusing pricing-snapshot.js.

import {
  assertMeetsPaddleMinimum,
  convertMinorUnitsExact,
  divRoundHalfAwayFromZero,
  getMinorUnitExponent,
  isPaddleSupportedCurrency,
  normalizeCurrency,
  parseDecimalToRational,
} from './payment-currency.js';
import {
  BASE_PHP_PLANS,
  computePppFactor,
  retailRoundMinorBigInt,
} from './pricing-snapshot.js';

export const ADAPTIVE_PRICING_VERSION = 'acl001-adaptive-v1';

export const ADAPTIVE_CAPACITY_CONFIG = Object.freeze({
  minCustomCapacity: 1000,          // Self-serve adaptive floor (matches Essential anchor)
  maxSelfServeCapacity: 15000,      // Self-serve ceiling (matches Institutional anchor)
  capacityStep: 50,                 // Authorized registered-voter increment step
  minExtensionCapacity: 50,         // Minimum additional voters per extension purchase
  maxExtensionCapacity: 14000,      // Maximum additional voters per single extension
  extensionFeePhpMinor: 0n,         // Owner-configurable per-extension fixed fee (0 = pure marginal)
  extensionMinPhpMinor: 0n,         // Owner-configurable extension floor in PHP minor units
  enterpriseThreshold: 15001,       // > 15,000 requires custom Enterprise quote
});

const ANCHORS = Object.freeze(
  BASE_PHP_PLANS.map((p) =>
    Object.freeze({
      tier: p.tier,
      key: p.key,
      name: p.key.charAt(0).toUpperCase() + p.key.slice(1),
      maxRegisteredVoters: p.maxRegisteredVoters,
      basePhpMinor: BigInt(p.basePhpMinor),
    })
  )
);

/**
 * Returns public commercial range and canonical anchor table for client display.
 */
export function getAdaptiveCapacityConfig() {
  return {
    version: ADAPTIVE_PRICING_VERSION,
    minCustomCapacity: ADAPTIVE_CAPACITY_CONFIG.minCustomCapacity,
    maxSelfServeCapacity: ADAPTIVE_CAPACITY_CONFIG.maxSelfServeCapacity,
    capacityStep: ADAPTIVE_CAPACITY_CONFIG.capacityStep,
    minExtensionCapacity: ADAPTIVE_CAPACITY_CONFIG.minExtensionCapacity,
    maxExtensionCapacity: ADAPTIVE_CAPACITY_CONFIG.maxExtensionCapacity,
    enterpriseThreshold: ADAPTIVE_CAPACITY_CONFIG.enterpriseThreshold,
    anchors: ANCHORS.map((a) => ({
      tier: a.tier,
      key: a.key,
      name: a.name,
      maxRegisteredVoters: a.maxRegisteredVoters,
      basePhpMinor: a.basePhpMinor.toString(),
    })),
    invariants: {
      maxElectionsPerLicense: 1,
      extensionsGrantAdditionalElections: false,
      transferableCapacityAllowed: false,
      pooledCapacityAllowed: false,
    },
  };
}

/**
 * Validates a requested custom initial registered voter capacity.
 */
export function validateCustomCapacity(rawCapacity, cfg = ADAPTIVE_CAPACITY_CONFIG) {
  const cap = Number(rawCapacity);
  if (!Number.isInteger(cap) || cap <= 0) {
    return { ok: false, code: 'CAPACITY_INVALID', message: 'Registered voter capacity must be a positive whole number.' };
  }
  if (cap > cfg.maxSelfServeCapacity) {
    return {
      ok: false,
      code: 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE',
      message: `Capacities above ${cfg.maxSelfServeCapacity.toLocaleString('en-US')} registered voters require an Enterprise quote.`,
    };
  }
  if (cap < cfg.minCustomCapacity) {
    return {
      ok: false,
      code: 'CAPACITY_BELOW_MINIMUM',
      message: `Minimum custom license capacity is ${cfg.minCustomCapacity.toLocaleString('en-US')} registered voters.`,
    };
  }
  if (cap % cfg.capacityStep !== 0) {
    return {
      ok: false,
      code: 'CAPACITY_STEP_INVALID',
      message: `Registered voter capacity must be in increments of ${cfg.capacityStep} voters.`,
    };
  }
  return { ok: true, capacity: cap };
}

/**
 * Validates a post-purchase capacity extension request against the current effective capacity.
 */
export function validateExtensionCapacity({
  currentEffectiveCapacity,
  additionalCapacity,
  cfg = ADAPTIVE_CAPACITY_CONFIG,
}) {
  const current = Number(currentEffectiveCapacity);
  const delta = Number(additionalCapacity);
  if (!Number.isInteger(current) || current <= 0) {
    return { ok: false, code: 'LICENSE_CAPACITY_INVALID', message: 'Existing license capacity is invalid.' };
  }
  if (!Number.isInteger(delta) || delta <= 0) {
    return { ok: false, code: 'EXTENSION_CAPACITY_INVALID', message: 'Additional registered voters must be a positive whole number.' };
  }
  if (delta < cfg.minExtensionCapacity) {
    return {
      ok: false,
      code: 'EXTENSION_BELOW_MINIMUM',
      message: `Minimum capacity extension is ${cfg.minExtensionCapacity} additional registered voters.`,
    };
  }
  if (delta % cfg.capacityStep !== 0) {
    return {
      ok: false,
      code: 'EXTENSION_STEP_INVALID',
      message: `Capacity extensions must be in increments of ${cfg.capacityStep} registered voters.`,
    };
  }
  if (delta > cfg.maxExtensionCapacity) {
    return {
      ok: false,
      code: 'EXTENSION_ABOVE_MAX_INCREMENT',
      message: `Single extension cannot exceed ${cfg.maxExtensionCapacity.toLocaleString('en-US')} additional registered voters.`,
    };
  }
  const nextEffective = current + delta;
  if (nextEffective > cfg.maxSelfServeCapacity) {
    return {
      ok: false,
      code: 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE',
      message: `Extending to ${nextEffective.toLocaleString('en-US')} registered voters exceeds the self-serve limit of ${cfg.maxSelfServeCapacity.toLocaleString('en-US')}. Contact sales for an Enterprise quote.`,
    };
  }
  return {
    ok: true,
    currentEffectiveCapacity: current,
    additionalCapacity: delta,
    proposedEffectiveCapacity: nextEffective,
  };
}

/**
 * Classifies the display/reference tier band for a given registered voter capacity.
 * Note: An adaptive license of 1,500 voters maps to the Essential base band (anchor bracket)
 * while permanently preserving its exact purchased capacity (1,500).
 */
export function resolveAnchorBracket(capacity) {
  const cap = Number(capacity);
  if (cap <= ANCHORS[0].maxRegisteredVoters) {
    return { lower: ANCHORS[0], upper: ANCHORS[0], exactAnchor: cap === ANCHORS[0].maxRegisteredVoters, tier: ANCHORS[0].tier, planKey: ANCHORS[0].key, planName: ANCHORS[0].name };
  }
  for (let i = 0; i < ANCHORS.length - 1; i++) {
    const lower = ANCHORS[i];
    const upper = ANCHORS[i + 1];
    if (cap <= upper.maxRegisteredVoters) {
      const exactLower = cap === lower.maxRegisteredVoters;
      const exactUpper = cap === upper.maxRegisteredVoters;
      const ref = exactUpper ? upper : lower;
      return {
        lower,
        upper,
        exactAnchor: exactLower || exactUpper,
        tier: ref.tier,
        planKey: ref.key,
        planName: ref.name,
      };
    }
  }
  const top = ANCHORS[ANCHORS.length - 1];
  return { lower: top, upper: top, exactAnchor: cap === top.maxRegisteredVoters, tier: top.tier, planKey: top.key, planName: top.name };
}

/**
 * Pure BigInt piecewise-linear interpolation over canonical paid anchor prices.
 * Returns exact PHP minor units (centavos).
 *
 * Verified anchor preservation:
 *   C =  1,000 ->  24,900 (PHP   249.00)
 *   C =  1,500 ->  29,900 (PHP   299.00)  [+PHP 50.00 = PHP 0.10/voter]
 *   C =  3,500 ->  49,900 (PHP   499.00)
 *   C =  7,000 ->  99,900 (PHP   999.00)
 *   C = 15,000 -> 199,900 (PHP 1,999.00)
 */
export function computeBasePhpMinorForCapacity(capacity) {
  const capBig = BigInt(capacity);
  const first = ANCHORS[0];
  if (capBig <= BigInt(first.maxRegisteredVoters)) {
    return first.basePhpMinor;
  }
  const last = ANCHORS[ANCHORS.length - 1];
  if (capBig > BigInt(last.maxRegisteredVoters)) {
    throw new Error('CAPACITY_REQUIRES_ENTERPRISE_QUOTE');
  }

  for (let i = 0; i < ANCHORS.length - 1; i++) {
    const low = ANCHORS[i];
    const high = ANCHORS[i + 1];
    const lowCap = BigInt(low.maxRegisteredVoters);
    const highCap = BigInt(high.maxRegisteredVoters);
    if (capBig === lowCap) return low.basePhpMinor;
    if (capBig === highCap) return high.basePhpMinor;
    if (capBig > lowCap && capBig < highCap) {
      const spanCap = highCap - lowCap;
      const spanPrice = high.basePhpMinor - low.basePhpMinor;
      const deltaCap = capBig - lowCap;
      const interpolated = low.basePhpMinor + divRoundHalfAwayFromZero(deltaCap * spanPrice, spanCap);
      // Guarantee monotonic non-decreasing vs lower anchor
      return interpolated < low.basePhpMinor ? low.basePhpMinor : interpolated;
    }
  }
  return last.basePhpMinor;
}

/**
 * Computes marginal base PHP minor units for a capacity extension (C_current -> C_current + delta).
 * Uses exact difference P(C_new) - P(C_current) plus any configured fee/floor.
 * Satisfies non-arbitrage: buying in steps is never cheaper than buying upfront.
 */
export function computeExtensionBasePhpMinor({
  currentEffectiveCapacity,
  additionalCapacity,
  cfg = ADAPTIVE_CAPACITY_CONFIG,
}) {
  const currentMinor = computeBasePhpMinorForCapacity(currentEffectiveCapacity);
  const nextMinor = computeBasePhpMinorForCapacity(currentEffectiveCapacity + additionalCapacity);
  const marginalMinor = nextMinor > currentMinor ? nextMinor - currentMinor : 0n;
  const withFee = marginalMinor + BigInt(cfg.extensionFeePhpMinor || 0n);
  const minFloor = BigInt(cfg.extensionMinPhpMinor || 0n);
  return withFee < minFloor ? minFloor : withFee;
}

/**
 * Applies the canonical single-pass FX + bounded PPP conversion pipeline to a PHP minor amount.
 * Preserves exact fixed-tier anchor amounts when displayCurrency === 'PHP'.
 */
export function convertAdaptivePhpMinorToSnapshotQuote({
  basePhpMinor,
  snapshot,
  preserveExactWhole = false,
}) {
  const displayCur = normalizeCurrency(snapshot?.displayCurrency || 'PHP');
  const paymentCur = normalizeCurrency(snapshot?.paymentCurrency || displayCur);
  if (!displayCur || !paymentCur) throw new Error('INVALID_SNAPSHOT_CURRENCY');
  if (!isPaddleSupportedCurrency(paymentCur)) throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');

  const phpToDisplayRate = String(snapshot?.phpToDisplayRate || '1');
  const displayToPaymentRate = String(snapshot?.displayToPaymentRate || '1');
  const displayDecimals = getMinorUnitExponent(displayCur);
  const paymentDecimals = getMinorUnitExponent(paymentCur);

  // Extract single bounded PPP factor recorded on the active snapshot
  const snapTier = Array.isArray(snapshot?.tiers) && snapshot.tiers.length > 0 ? snapshot.tiers[0] : null;
  const pppFactorRaw = snapTier && Number.isFinite(Number(snapTier.pppFactorApplied)) && Number(snapTier.pppFactorApplied) > 0
    ? Number(snapTier.pppFactorApplied)
    : 1;
  const { num: factorNum, scale: factorScale } = parseDecimalToRational(pppFactorRaw.toFixed(6));
  const factorDenom = 10n ** BigInt(factorScale);

  const phpMinorBig = BigInt(basePhpMinor);
  let displayMinor;
  if (displayCur === 'PHP') {
    displayMinor = phpMinorBig;
  } else {
    const convertedBaseMinor = BigInt(
      convertMinorUnitsExact(phpMinorBig.toString(), 'PHP', displayCur, phpToDisplayRate)
    );
    const scaledMinor = divRoundHalfAwayFromZero(convertedBaseMinor * factorNum, factorDenom);
    displayMinor = preserveExactWhole
      ? retailRoundMinorBigInt(scaledMinor, displayDecimals)
      : scaledMinor;
  }

  let paymentMinor = BigInt(
    displayCur === paymentCur
      ? displayMinor.toString()
      : convertMinorUnitsExact(displayMinor.toString(), displayCur, paymentCur, displayToPaymentRate)
  );

  // Paddle minimum enforcement — never silently fail or undercharge
  const minCheck = assertMeetsPaddleMinimum(paymentMinor.toString(), paymentCur);
  const belowPaddleMinimum = !minCheck.ok;

  return {
    basePhpMinor: phpMinorBig.toString(),
    displayCurrency: displayCur,
    displayAmountMinor: displayMinor.toString(),
    displayDecimals,
    paymentCurrency: paymentCur,
    paymentAmountMinor: paymentMinor.toString(),
    paymentDecimals,
    pppFactorApplied: Number(pppFactorRaw.toFixed(6)),
    pppApplied: Boolean(snapshot?.pppApplied),
    belowPaddleMinimum,
    paddleMinimumMinor: minCheck.minMinor ? String(minCheck.minMinor) : null,
  };
}

/**
 * Produces a server-authoritative adaptive initial license quote from an active pricing snapshot.
 */
export function buildAdaptiveLicenseQuote({ capacity, snapshot, nowMs = Date.now(), cfg = ADAPTIVE_CAPACITY_CONFIG }) {
  const validation = validateCustomCapacity(capacity, cfg);
  if (!validation.ok) return { ok: false, status: validation.code === 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE' ? 422 : 400, error: validation.code, message: validation.message };
  if (!snapshot) return { ok: false, status: 503, error: 'SNAPSHOT_NOT_FOUND', message: 'Pricing snapshot unavailable.' };

  const cap = validation.capacity;
  const bracket = resolveAnchorBracket(cap);
  const exactTierMatch = ANCHORS.find((a) => a.maxRegisteredVoters === cap) || null;
  const phpMinor = computeBasePhpMinorForCapacity(cap);

  let pricing;
  if (exactTierMatch && Array.isArray(snapshot.tiers)) {
    const snapTier = snapshot.tiers.find((t) => t.tier === exactTierMatch.tier);
    if (snapTier) {
      pricing = {
        basePhpMinor: String(snapTier.basePhpMinor),
        displayCurrency: snapTier.displayCurrency,
        displayAmountMinor: String(snapTier.displayAmountMinor),
        displayDecimals: snapTier.displayDecimals,
        paymentCurrency: snapTier.paymentCurrency,
        paymentAmountMinor: String(snapTier.paymentAmountMinor),
        paymentDecimals: snapTier.paymentDecimals,
        pppFactorApplied: Number(snapTier.pppFactorApplied ?? 1),
        pppApplied: Boolean(snapshot.pppApplied),
        belowPaddleMinimum: false,
        paddleMinimumMinor: null,
      };
    }
  }
  if (!pricing) {
    pricing = convertAdaptivePhpMinorToSnapshotQuote({
      basePhpMinor: phpMinor,
      snapshot,
      preserveExactWhole: true,
    });
  }

  if (pricing.belowPaddleMinimum) {
    return {
      ok: false,
      status: 422,
      error: 'BELOW_PADDLE_MINIMUM',
      message: 'Computed amount is below minimum payment threshold.',
    };
  }

  return {
    ok: true,
    quote: {
      quoteType: 'initial_license',
      capacityType: exactTierMatch ? 'fixed' : 'custom',
      registeredVoterCapacity: cap,
      baseCapacity: cap,
      electionAllowance: 1,
      tier: bracket.tier,
      planKey: bracket.planKey,
      planName: bracket.planName,
      exactAnchor: Boolean(exactTierMatch),
      bracketLower: { voters: bracket.lower.maxRegisteredVoters, key: bracket.lower.key },
      bracketUpper: { voters: bracket.upper.maxRegisteredVoters, key: bracket.upper.key },
      snapshotId: snapshot.snapshotId,
      algorithmVersion: ADAPTIVE_PRICING_VERSION,
      baseAlgorithmVersion: snapshot.algorithmVersion || null,
      countryCode: snapshot.countryCode,
      ...pricing,
      quotedAtMs: nowMs,
    },
  };
}

/**
 * Produces a server-authoritative capacity extension quote for an existing eligible license.
 */
export function buildCapacityExtensionQuote({
  currentEffectiveCapacity,
  additionalCapacity,
  snapshot,
  nowMs = Date.now(),
  cfg = ADAPTIVE_CAPACITY_CONFIG,
}) {
  const validation = validateExtensionCapacity({ currentEffectiveCapacity, additionalCapacity, cfg });
  if (!validation.ok) {
    return {
      ok: false,
      status: validation.code === 'CAPACITY_REQUIRES_ENTERPRISE_QUOTE' ? 422 : 400,
      error: validation.code,
      message: validation.message,
    };
  }
  if (!snapshot) return { ok: false, status: 503, error: 'SNAPSHOT_NOT_FOUND', message: 'Pricing snapshot unavailable.' };

  const basePhpMinor = computeExtensionBasePhpMinor({
    currentEffectiveCapacity: validation.currentEffectiveCapacity,
    additionalCapacity: validation.additionalCapacity,
    cfg,
  });

  const pricing = convertAdaptivePhpMinorToSnapshotQuote({
    basePhpMinor,
    snapshot,
    preserveExactWhole: false,
  });

  if (pricing.belowPaddleMinimum) {
    return {
      ok: false,
      status: 422,
      error: 'EXTENSION_BELOW_PADDLE_MINIMUM',
      message: 'This extension increment falls below the payment processor minimum. Increase the additional voter capacity.',
      minimumRequiredMinor: pricing.paddleMinimumMinor,
      paymentCurrency: pricing.paymentCurrency,
    };
  }

  return {
    ok: true,
    quote: {
      quoteType: 'capacity_extension',
      currentEffectiveCapacity: validation.currentEffectiveCapacity,
      additionalCapacity: validation.additionalCapacity,
      proposedEffectiveCapacity: validation.proposedEffectiveCapacity,
      electionAllowanceDelta: 0,
      snapshotId: snapshot.snapshotId,
      algorithmVersion: ADAPTIVE_PRICING_VERSION,
      baseAlgorithmVersion: snapshot.algorithmVersion || null,
      countryCode: snapshot.countryCode,
      ...pricing,
      quotedAtMs: nowMs,
    },
  };
}
