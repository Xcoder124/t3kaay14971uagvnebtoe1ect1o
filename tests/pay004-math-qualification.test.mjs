import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
globalThis.crypto ??= webcrypto;

import { regionalPrice, loadRegionalPrice, parseSdmx, retailRound, PRICING_VERSION } from '../src/lib/regional-pricing.js';
import { buildDualCurrencyPrice } from '../src/lib/payment-currency.js';

// Fixed deterministic timestamp for reproducible offline qualification.
const FX_UNIX = 1797724800; // 2026-12-20T00:00:00Z
const FX_DATE = '2026-12-20';
const NOW_MS = FX_UNIX * 1000 + 3600 * 1000; // 1 hour after snapshot (fresh)

// Deterministic synthetic FX fixture matching open.er-api.com/v6/latest/PHP schema.
// All rates are units of target currency per 1 PHP.
const FIXTURE_FX = {
  result: 'success',
  base_code: 'PHP',
  time_last_update_unix: FX_UNIX,
  rates: {
    PHP: 1,
    USD: 0.0175,   // ~57.1429 PHP per USD
    EUR: 0.0161,   // ~62.1118 PHP per EUR
    CHF: 0.0154,   // ~64.9351 PHP per CHF
    JPY: 2.65,     // ~0.3774 PHP per JPY
    INR: 1.48,     // ~0.6757 PHP per INR
    MYR: 0.078     // ~12.8205 PHP per MYR
  }
};

// Deterministic synthetic IMF PPPEX fixture matching imf.org/external/datamapper/api/v1/PPPEX schema.
// Reference year 2025 (most recent common year <= 2026 within [2023..2026]).
const FIXTURE_PPP = {
  values: {
    PPPEX: {
      PHL: { '2024': 19.50, '2025': 20.00 },
      USA: { '2024': 1.00,  '2025': 1.00 },
      CHE: { '2024': 1.12,  '2025': 1.14 },
      DEU: { '2024': 0.72,  '2025': 0.74 },
      PRT: { '2024': 0.56,  '2025': 0.57 },
      JPN: { '2024': 94.00, '2025': 95.00 },
      IND: { '2024': 20.20, '2025': 20.50 },
      MYS: { '2024': 1.45,  '2025': 1.48 },
      ECU: { '2024': 0.44,  '2025': 0.45 }
    }
  }
};

const BASE_PHP = [0, 249, 499, 999, 1999];

function expectedMath(country, planId, fx, ppp) {
  const currency = regionalPrice(0, country, fx, ppp, NOW_MS).currency;
  const basePhp = BASE_PHP[planId];
  const rate = currency === 'PHP' ? 1 : fx.rates[currency];
  const fxUsdToPhp = 1 / fx.rates.USD;
  const fxUsdToC = rate / fx.rates.USD;
  const pppC = ppp?.values?.PPPEX?.[
    { PH: 'PHL', US: 'USA', CH: 'CHE', DE: 'DEU', PT: 'PRT', JP: 'JPN', IN: 'IND', MY: 'MYS', EC: 'ECU' }[country]
  ]?.['2025'] ?? null;
  const pppPh = ppp?.values?.PPPEX?.PHL?.['2025'] ?? null;

  if (currency === 'PHP' || !pppC || !pppPh) {
    return {
      currency, basePhp, rate, fxUsdToPhp, fxUsdToC,
      pppC: null, pppPh: null, pliC: null, pliPh: null,
      ratio: null, unboundedA: null, boundedM: 1,
      unrounded: basePhp * rate * 1
    };
  }
  const pliC = pppC / fxUsdToC;
  const pliPh = pppPh / fxUsdToPhp;
  const ratio = pliC / pliPh;
  const unboundedA = Math.sqrt(ratio);
  const boundedM = Math.min(3, Math.max(1, unboundedA));
  return {
    currency, basePhp, rate, fxUsdToPhp, fxUsdToC,
    pppC, pppPh, pliC, pliPh,
    ratio, unboundedA, boundedM,
    unrounded: basePhp * rate * boundedM
  };
}

test('MATH-01..05: Exact algebraic match across representative economies (including clamping bounds)', () => {
  const cases = [
    { country: 'PH', planId: 1, expectSource: 'base', expectFactorEq: 1 },
    { country: 'US', planId: 1, expectSource: 'ppp' },
    { country: 'CH', planId: 1, expectSource: 'ppp' },
    { country: 'DE', planId: 1, expectSource: 'ppp' },
    { country: 'PT', planId: 1, expectSource: 'ppp' },
    { country: 'JP', planId: 1, expectSource: 'ppp' },
    { country: 'IN', planId: 1, expectSource: 'ppp', expectFactorEq: 1 }, // lower bound clamped
    { country: 'MY', planId: 1, expectSource: 'ppp' },
    { country: 'EC', planId: 1, expectSource: 'ppp' }
  ];

  for (const tc of cases) {
    const res = regionalPrice(tc.planId, tc.country, FIXTURE_FX, FIXTURE_PPP, NOW_MS);
    const exp = expectedMath(tc.country, tc.planId, FIXTURE_FX, FIXTURE_PPP);

    assert.equal(res.version, PRICING_VERSION);
    assert.equal(res.country, tc.country);
    assert.equal(res.currency, exp.currency);
    assert.equal(res.source, tc.expectSource);
    assert.equal(res.fallbackUsed, false);
    assert.equal(res.math.multiplierAppliedCount, 1);

    if (tc.country === 'PH') {
      assert.equal(res.amountMinor, 24900);
      assert.equal(res.factor, 1);
      assert.equal(res.pppStatus, 'not_applicable');
    } else {
      assert.equal(res.fxDate, FX_DATE);
      assert.equal(res.year, '2025');
      assert.equal(res.pppStatus, 'applied');
      // Check MATH-01 & MATH-02 algebraic equivalence within 1e-12
      assert.ok(Math.abs(res.math.pliCountry - exp.pliC) < 1e-12);
      assert.ok(Math.abs(res.math.pliPhp - exp.pliPh) < 1e-12);
      assert.ok(Math.abs(res.math.relativePriceLevelRatio - exp.ratio) < 1e-12);
      // Check MATH-03 sqrt moderation
      assert.ok(Math.abs(res.math.unboundedSqrtMultiplier - exp.unboundedA) < 1e-12);
      // Check MATH-04 bounds [1, 3]
      assert.ok(Math.abs(res.factor - exp.boundedM) < 1e-12);
      assert.ok(res.factor >= 1 && res.factor <= 3);
      if (tc.expectFactorEq !== undefined) {
        assert.equal(res.factor, tc.expectFactorEq);
      }
      // Check MATH-05 unrounded price
      assert.ok(Math.abs(res.math.unroundedPrice - exp.unrounded) < 1e-12);
    }
  }
});

test('MATH-04: Upper bound clamps M(c) strictly at 3 when A(c) > 3', () => {
  const extremePpp = {
    values: {
      PPPEX: {
        PHL: { '2025': 20.00 },
        USA: { '2025': 10.00 } // extreme synthetic PPP -> ratio > 9 -> sqrt > 3
      }
    }
  };
  const res = regionalPrice(1, 'US', FIXTURE_FX, extremePpp, NOW_MS);
  assert.ok(res.math.unboundedSqrtMultiplier > 3);
  assert.equal(res.factor, 3);
  assert.equal(res.math.boundedMultiplier, 3);
  assert.equal(res.source, 'ppp');
  assert.equal(res.pppStatus, 'applied');
});

test('Same currency produces different regional prices across economies (EUR: DE vs PT, USD: US vs EC)', () => {
  const de = regionalPrice(4, 'DE', FIXTURE_FX, FIXTURE_PPP, NOW_MS);
  const pt = regionalPrice(4, 'PT', FIXTURE_FX, FIXTURE_PPP, NOW_MS);
  assert.equal(de.currency, 'EUR');
  assert.equal(pt.currency, 'EUR');
  assert.ok(de.factor > pt.factor, `DE factor (${de.factor}) should exceed PT factor (${pt.factor})`);
  assert.ok(de.amountMinor > pt.amountMinor, `DE price (${de.amountMinor}) should exceed PT price (${pt.amountMinor})`);

  const us = regionalPrice(4, 'US', FIXTURE_FX, FIXTURE_PPP, NOW_MS);
  const ec = regionalPrice(4, 'EC', FIXTURE_FX, FIXTURE_PPP, NOW_MS);
  assert.equal(us.currency, 'USD');
  assert.equal(ec.currency, 'USD');
  assert.ok(us.factor > ec.factor, `US factor (${us.factor}) should exceed EC factor (${ec.factor})`);
  assert.ok(us.amountMinor > ec.amountMinor, `US price (${us.amountMinor}) should exceed EC price (${ec.amountMinor})`);
});

test('Regional multiplier is applied exactly once across dual-currency Paddle conversion (MYR -> USD, M > 1)', () => {
  // Use a synthetic PPP where Malaysia's PLI exceeds PH so M(MY) > 1 strictly.
  const higherMyPpp = {
    values: { PPPEX: { PHL: { '2025': 20.00 }, MYS: { '2025': 2.50 } } }
  };
  const my = regionalPrice(2, 'MY', FIXTURE_FX, higherMyPpp, NOW_MS);
  assert.equal(my.currency, 'MYR');
  assert.equal(my.source, 'ppp');
  assert.ok(my.factor > 1, `Expected MY factor > 1, got ${my.factor}`);
  assert.equal(my.math.multiplierAppliedCount, 1);

  const dual = buildDualCurrencyPrice(my, { nowMs: NOW_MS });
  assert.equal(dual.currencyConverted, true);
  assert.deepEqual(dual.display, { currency: 'MYR', amountMinor: my.amountMinor });
  // Payment currency conversion must only multiply display amount by FX(MYR -> USD), NOT by M(MY) again.
  const expectedUsdMinor = Math.round((my.amountMinor / 100) * (FIXTURE_FX.rates.USD / FIXTURE_FX.rates.MYR) * 100);
  assert.deepEqual(dual.payment, { currency: 'USD', amountMinor: expectedUsdMinor });
});

test('Free plan (planId 0) stays zero across all countries with multiplierAppliedCount === 0', () => {
  for (const c of ['PH', 'US', 'DE', 'PT', 'JP', 'IN', 'MY', 'EC']) {
    const res = regionalPrice(0, c, FIXTURE_FX, FIXTURE_PPP, NOW_MS);
    assert.equal(res.amountMinor, 0);
    assert.equal(res.fallbackUsed, false);
    assert.equal(res.math.multiplierAppliedCount, 0);
    assert.equal(res.pppStatus, 'not_applicable');
  }
});

test('FX-only fallback is explicitly marked and NEVER represented as PPP-adjusted', () => {
  const deFallback = regionalPrice(1, 'DE', FIXTURE_FX, null, NOW_MS, 'USD', { pppErrorCode: 'PRICING_PROVIDER_UNAVAILABLE' });
  assert.equal(deFallback.source, 'fx');
  assert.equal(deFallback.pppStatus, 'unavailable_fx_fallback');
  assert.equal(deFallback.fallbackUsed, true);
  assert.equal(deFallback.pppErrorCode, 'PRICING_PROVIDER_UNAVAILABLE');
  assert.equal(deFallback.factor, 1);
  assert.equal(deFallback.year, null);
  assert.equal(deFallback.math.pppCountry, null);
  assert.equal(deFallback.math.pliCountry, null);
});

test('MATH-06: Strict monotonicity across paid tiers and retailRound 5% charm rule', () => {
  for (const c of ['PH', 'US', 'CH', 'DE', 'PT', 'JP', 'IN', 'MY', 'EC']) {
    let prev = 0;
    for (let planId = 1; planId <= 4; planId++) {
      const res = regionalPrice(planId, c, FIXTURE_FX, FIXTURE_PPP, NOW_MS);
      assert.ok(res.amountMinor > prev, `${c} plan ${planId} must strictly exceed plan ${planId - 1}`);
      prev = res.amountMinor;
    }
  }
  // Verify retailRound charm behavior & 5% limit
  assert.equal(retailRound(0), 0);
  assert.equal(retailRound(29.3), 29);       // step 10 -> charm 29 (diff 0.3 / 29.3 = 1.02% <= 5%)
  assert.equal(retailRound(4.4), 4);         // step 10 -> charm 9 is >5% away -> whole 4
  assert.equal(retailRound(10190), 10199);   // step 100 -> charm 10199 (0.09% <= 5%)
  assert.equal(retailRound(100850), 100999); // step 1000 -> charm 100999 (0.15% <= 5%)
});

test('parseSdmx normalizes IMF SDMX 3.0 JSON and applies PPP multiplier (prevents $14 -> $8 regression)', () => {
  const sdmx = {
    data: {
      structures: [{
        dimensions: {
          series: [
            { id: 'INDICATOR', values: [{ id: 'PPPEX' }] },
            { id: 'FREQ', values: [{ id: 'A' }] },
            { id: 'COUNTRY', values: [{ id: 'PHL' }, { id: 'USA' }] }
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ id: '2025' }] }]
        }
      }],
      dataSets: [{
        series: {
          '0:0:0': { observations: { '0': ['20.0'] } },
          '0:0:1': { observations: { '0': ['1.0'] } }
        }
      }]
    }
  };
  const parsed = parseSdmx(sdmx);
  assert.equal(parsed.values.PPPEX.PHL['2025'], 20);
  assert.equal(parsed.values.PPPEX.USA['2025'], 1);

  const fxNow = {
    result: 'success',
    base_code: 'PHP',
    time_last_update_unix: Math.floor(Date.now() / 1000),
    rates: { PHP: 1, USD: 0.0169 }
  };
  const withSdmx = regionalPrice(2, 'US', fxNow, sdmx, Date.now());
  assert.equal(withSdmx.source, 'ppp');
  assert.equal(withSdmx.pppStatus, 'applied');
  assert.equal(withSdmx.fallbackUsed, false);
  assert.ok(withSdmx.factor > 1.6);
  assert.ok(withSdmx.amountMinor >= 1400, `Expected PPP-adjusted >= $14.00, got ${withSdmx.amountMinor}`);
});

test('loadRegionalPrice prefers same-origin /api/eboto/pricing/ppp proxy and uses it before imf.org', async () => {
  const origFetch = globalThis.fetch;
  const calledUrls = [];
  const freshUnix = Math.floor(Date.now() / 1000);
  globalThis.fetch = async (url) => {
    const s = String(url);
    calledUrls.push(s);
    if (s.includes('open.er-api.com')) {
      return new Response(JSON.stringify({
        result: 'success',
        base_code: 'PHP',
        time_last_update_unix: freshUnix,
        rates: { PHP: 1, USD: 0.0169 }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s === 'https://e-boto.pages.dev/api/eboto/pricing/ppp') {
      return new Response(JSON.stringify({
        values: { PPPEX: { PHL: { '2025': 20.0 }, USA: { '2025': 1.0 } } }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(null, { status: 503 });
  };
  try {
    const res = await loadRegionalPrice(2, 'US', { origin: 'https://e-boto.pages.dev' });
    assert.equal(res.source, 'ppp');
    assert.equal(res.pppStatus, 'applied');
    assert.equal(res.fallbackUsed, false);
    assert.equal(res.pppSourceUrl, 'https://e-boto.pages.dev/api/eboto/pricing/ppp');
    assert.ok(res.amountMinor >= 1400);
    assert.equal(calledUrls.includes('https://www.imf.org/external/datamapper/api/v1/PPPEX'), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});
