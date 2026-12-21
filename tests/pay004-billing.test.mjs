import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
globalThis.crypto ??= webcrypto;

import {
  PADDLE_SUPPORTED_CURRENCIES,
  isPaddleSupportedCurrency,
  currencyDecimals,
  convertMinorUnits,
  buildDualCurrencyPrice,
  resolveOrderPayment,
  resolveOrderDisplay,
  computeDisplayPreviewTotals
} from '../src/lib/payment-currency.js';

import {
  billingPlan,
  paddleSandboxRequest,
  regionalItem,
  previewTotals,
  transactionMatchesOrder,
  completedMatches,
  verifyPaddleSignature,
  publicOrder
} from '../src/lib/billing-core.js';

const NOW_ISO = new Date().toISOString();
const NOW_MS = Date.parse(NOW_ISO);
const SAMPLE_PRO_ID = 'pro_01h1vjes1y163xfj1rh1tkfb65';
const SAMPLE_TXN_ID = 'txn_01h1vjes1y163xfj1rh1tkfb66';
const SAMPLE_PRI_ID = 'pri_01h1vjes1y163xfj1rh1tkfb67';

// Synthetic test fixture rate only — production never hardcodes FX rates.
const TEST_PHP_TO_USD_FX = {
  from: 'PHP',
  to: 'USD',
  rate: 0.0175,
  source: 'test_fixture_fx',
  quotedAt: NOW_ISO
};

test('1. Paddle 33-currency allowlist excludes PHP and includes documented supported codes', () => {
  assert.equal(PADDLE_SUPPORTED_CURRENCIES.size, 33);
  assert.equal(isPaddleSupportedCurrency('PHP'), false);
  for (const code of ['USD', 'EUR', 'GBP', 'JPY', 'KRW', 'CLP', 'SGD', 'AUD', 'CAD', 'INR']) {
    assert.equal(isPaddleSupportedCurrency(code), true, `${code} should be supported`);
  }
  assert.equal(currencyDecimals('JPY'), 0);
  assert.equal(currencyDecimals('KRW'), 0);
  assert.equal(currencyDecimals('CLP'), 0);
  assert.equal(currencyDecimals('USD'), 2);
  assert.equal(currencyDecimals('PHP'), 2);
});

test('2. PH Essential plan retains PHP display and converts to USD payment with validated FX', () => {
  const dual = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 24900,
    productId: SAMPLE_PRO_ID
  }, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS });

  assert.deepEqual(dual.display, { currency: 'PHP', amountMinor: 24900 });
  assert.deepEqual(dual.payment, { currency: 'USD', amountMinor: 436 }); // 249.00 * 0.0175 = 4.3575 -> 436 cents
  assert.equal(dual.currencyConverted, true);
  assert.equal(dual.currency, 'USD');
  assert.equal(dual.amountMinor, 436);
  assert.equal(dual.fx.source, 'test_fixture_fx');
});

test('3. Supported currency (USD, JPY) skips FX conversion and keeps display === payment', () => {
  const usd = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'US',
    currency: 'USD',
    amountMinor: 999
  }, { nowMs: NOW_MS });
  assert.equal(usd.currencyConverted, false);
  assert.equal(usd.fx, null);
  assert.deepEqual(usd.display, { currency: 'USD', amountMinor: 999 });
  assert.deepEqual(usd.payment, { currency: 'USD', amountMinor: 999 });

  const jpy = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'JP',
    currency: 'JPY',
    amountMinor: 1500
  }, { nowMs: NOW_MS });
  assert.equal(jpy.currencyConverted, false);
  assert.deepEqual(jpy.payment, { currency: 'JPY', amountMinor: 1500 });
});

test('4. Minor-unit conversion handles 0-decimal and 2-decimal precision cleanly', () => {
  // 249.00 PHP -> JPY (0 decimals) at 2.65 JPY per PHP = 660 JPY
  assert.equal(convertMinorUnits(24900, 'PHP', 'JPY', 2.65), 660);
  // 1000 JPY (0 decimals) -> USD (2 decimals) at 0.0067 = 670 cents ($6.70)
  assert.equal(convertMinorUnits(1000, 'JPY', 'USD', 0.0067), 670);
  // Free plan zero stays zero
  assert.equal(convertMinorUnits(0, 'PHP', 'USD', 0.0175), 0);
});

test('5. Missing, invalid, mismatched, or stale FX fails closed with BILLING_FX_UNAVAILABLE', () => {
  const basePhp = { version: 'regional-v1', country: 'PH', currency: 'PHP', amountMinor: 24900 };
  assert.throws(() => buildDualCurrencyPrice(basePhp, { nowMs: NOW_MS }), /BILLING_FX_UNAVAILABLE/);
  assert.throws(() => buildDualCurrencyPrice(basePhp, { fx: { ...TEST_PHP_TO_USD_FX, rate: 0 }, nowMs: NOW_MS }), /BILLING_FX_UNAVAILABLE/);
  assert.throws(() => buildDualCurrencyPrice(basePhp, { fx: { ...TEST_PHP_TO_USD_FX, rate: -1 }, nowMs: NOW_MS }), /BILLING_FX_UNAVAILABLE/);
  assert.throws(() => buildDualCurrencyPrice(basePhp, { fx: { ...TEST_PHP_TO_USD_FX, rate: NaN }, nowMs: NOW_MS }), /BILLING_FX_UNAVAILABLE/);
  assert.throws(() => buildDualCurrencyPrice(basePhp, { fx: { ...TEST_PHP_TO_USD_FX, from: 'EUR' }, nowMs: NOW_MS }), /BILLING_FX_UNAVAILABLE/);
  assert.throws(() => buildDualCurrencyPrice(basePhp, {
    fx: { ...TEST_PHP_TO_USD_FX, quotedAt: new Date(NOW_MS - 72 * 60 * 60 * 1000).toISOString() },
    nowMs: NOW_MS
  }), /BILLING_FX_UNAVAILABLE/);
});

test('6. Enforces Paddle documented minimum charge for converted USD amount', () => {
  const tinyPhp = { version: 'regional-v1', country: 'PH', currency: 'PHP', amountMinor: 1000 }; // ₱10.00 -> $0.18 < $0.70
  assert.throws(() => buildDualCurrencyPrice(tinyPhp, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS }), /BILLING_INVALID_PRICE/);
});

test('7. Free plan (planId 0) requires no FX and keeps zero amounts', () => {
  const free = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 0
  }, { nowMs: NOW_MS });
  assert.equal(free.currencyConverted, false);
  assert.deepEqual(free.display, { currency: 'PHP', amountMinor: 0 });
  assert.deepEqual(free.payment, { currency: 'PHP', amountMinor: 0 });
});

test('8. regionalItem sends Paddle-supported payment currency and refuses PHP', () => {
  const plan = billingPlan(1);
  const dual = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 24900,
    productId: SAMPLE_PRO_ID
  }, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS });

  const item = regionalItem(plan, dual);
  assert.equal(item.quantity, 1);
  assert.equal(item.price.product_id, SAMPLE_PRO_ID);
  assert.equal(item.price.billing_cycle, null);
  assert.equal(item.price.tax_mode, 'external');
  assert.deepEqual(item.price.unit_price, { amount: '436', currency_code: 'USD' });
  assert.deepEqual(item.price.quantity, { minimum: 1, maximum: 1 });

  assert.throws(() => regionalItem(plan, {
    currency: 'PHP',
    amountMinor: 24900,
    productId: SAMPLE_PRO_ID
  }), /BILLING_UNSUPPORTED_PAYMENT_CURRENCY/);
});

test('9. previewTotals validates payment totals and reconciles display subtotal+tax===total', () => {
  const dual = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 24900,
    productId: SAMPLE_PRO_ID
  }, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS });

  // Tax-exclusive preview: $4.36 selling price (subtotal) + $0.52 tax (12%) = $4.88 total paid by buyer
  const previewTx = {
    currency_code: 'USD',
    details: {
      totals: {
        currency_code: 'USD',
        subtotal: '436',
        tax: '52',
        total: '488',
        discount: '0'
      }
    }
  };
  const totals = previewTotals(previewTx, dual);
  assert.equal(totals.currency, 'USD');
  assert.equal(totals.taxMode, 'external');
  assert.equal(totals.subtotalMinor, 436);
  assert.equal(totals.taxMinor, 52);
  assert.equal(totals.totalMinor, 488);
  assert.deepEqual(totals.payment, { currency: 'USD', subtotalMinor: 436, taxMinor: 52, totalMinor: 488 });
  assert.equal(totals.display.currency, 'PHP');
  assert.equal(totals.display.subtotalMinor, 24900);
  assert.equal(totals.display.totalMinor, totals.display.subtotalMinor + totals.display.taxMinor);
  assert.ok(totals.display.taxMinor > 0);

  // Reject tampered subtotal, wrong math, wrong currency, or unexpected discount
  assert.throws(() => previewTotals({
    currency_code: 'USD',
    details: { totals: { currency_code: 'USD', subtotal: '400', tax: '52', total: '452', discount: '0' } }
  }, dual), /BILLING_PRICE_MISMATCH/);

  assert.throws(() => previewTotals({
    currency_code: 'USD',
    details: { totals: { currency_code: 'USD', subtotal: '436', tax: '52', total: '500', discount: '0' } }
  }, dual), /BILLING_PRICE_MISMATCH/);

  assert.throws(() => previewTotals({
    currency_code: 'PHP',
    details: { totals: { currency_code: 'PHP', subtotal: '436', tax: '52', total: '488', discount: '0' } }
  }, dual), /BILLING_PRICE_MISMATCH/);

  assert.throws(() => previewTotals({
    currency_code: 'USD',
    details: { totals: { currency_code: 'USD', subtotal: '436', tax: '52', total: '488', discount: '10' } }
  }, dual), /BILLING_PRICE_MISMATCH/);
});

test('10. transactionMatchesOrder & completedMatches verify exact payment currency/amount and preserve legacy orders', () => {
  const dual = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 24900,
    productId: SAMPLE_PRO_ID
  }, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS });

  const order = {
    id: 'a'.repeat(40),
    uid: 'user_123',
    plan: billingPlan(1),
    price: dual,
    display: dual.display,
    payment: dual.payment,
    fx: dual.fx,
    environment: 'sandbox'
  };

  const validTx = {
    id: SAMPLE_TXN_ID,
    status: 'completed',
    collection_mode: 'automatic',
    currency_code: 'USD',
    custom_data: {
      eboto_order_id: order.id,
      eboto_uid: order.uid,
      eboto_plan: 'essential',
      eboto_environment: 'sandbox'
    },
    items: [{
      quantity: 1,
      price: {
        product_id: SAMPLE_PRO_ID,
        billing_cycle: null,
        quantity: { minimum: 1, maximum: 1 },
        unit_price: { currency_code: 'USD', amount: '436' }
      }
    }],
    details: {
      totals: {
        currency_code: 'USD',
        subtotal: '436',
        tax: '52',
        total: '488',
        discount: '0',
        balance: '0',
        credit: '0'
      }
    }
  };

  assert.equal(transactionMatchesOrder(validTx, order), true);
  assert.equal(completedMatches(validTx, order), true);

  // Tampered amount rejected
  const tamperedTx = structuredClone(validTx);
  tamperedTx.items[0].price.unit_price.amount = '435';
  assert.equal(transactionMatchesOrder(tamperedTx, order), false);
  assert.equal(completedMatches(tamperedTx, order), false);

  // Legacy single-currency catalog order remains compatible
  const legacyOrder = {
    id: 'b'.repeat(40),
    uid: 'user_456',
    plan: billingPlan(1),
    price: { priceId: SAMPLE_PRI_ID, currency: 'USD', amountMinor: 500 },
    environment: 'sandbox'
  };
  const legacyTx = {
    id: SAMPLE_TXN_ID,
    status: 'completed',
    collection_mode: 'automatic',
    currency_code: 'USD',
    custom_data: {
      eboto_order_id: legacyOrder.id,
      eboto_uid: legacyOrder.uid,
      eboto_plan: 'essential',
      eboto_environment: 'sandbox'
    },
    items: [{ quantity: 1, price: { id: SAMPLE_PRI_ID } }]
  };
  assert.equal(transactionMatchesOrder(legacyTx, legacyOrder), true);
  assert.equal(completedMatches(legacyTx, legacyOrder), true);
  assert.deepEqual(resolveOrderDisplay(legacyOrder), { currency: 'USD', amountMinor: 500 });
  assert.deepEqual(resolveOrderPayment(legacyOrder), { currency: 'USD', amountMinor: 500 });
});

test('11. paddleSandboxRequest preserves redirect:manual and rejects 3xx without leaking credentials', async () => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const logged = [];
  let capturedRedirect = null;
  const secretKey = 'pdl_sdbx_apikey_SUPER_SECRET_DO_NOT_LOG';

  console.error = (...args) => logged.push(args.join(' '));
  globalThis.fetch = async (req) => {
    capturedRedirect = req.redirect;
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
  };

  try {
    const env = {
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_SANDBOX_API_KEY: secretKey,
      PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_secret',
      PADDLE_SANDBOX_PRICE_IDS: '{}'
    };
    await assert.rejects(() => paddleSandboxRequest(env, '/transactions/preview', { method: 'POST', body: {} }), /PADDLE_UNEXPECTED_REDIRECT/);
    assert.equal(capturedRedirect, 'manual');
    assert.equal(logged.some(l => l.includes(secretKey)), false);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test('12. verifyPaddleSignature accepts valid signature and rejects tampered payload or stale timestamp', async () => {
  const secret = 'test_webhook_secret_key';
  const raw = JSON.stringify({ event_id: 'evt_01h1vjes1y163xfj1rh1tkfb68', event_type: 'transaction.completed' });
  const ts = Math.floor(NOW_MS / 1000);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}:${raw}`)));
  const h1 = [...sigBytes].map(x => x.toString(16).padStart(2, '0')).join('');

  assert.equal(await verifyPaddleSignature(raw, `ts=${ts};h1=${h1}`, secret, NOW_MS), true);
  assert.equal(await verifyPaddleSignature(raw + ' ', `ts=${ts};h1=${h1}`, secret, NOW_MS), false);
  assert.equal(await verifyPaddleSignature(raw, `ts=${ts - 600};h1=${h1}`, secret, NOW_MS), false);
});

test('13. publicOrder exposes dual-currency display, payment, and fx fields with backward compatibility', () => {
  const dual = buildDualCurrencyPrice({
    version: 'regional-v1',
    country: 'PH',
    currency: 'PHP',
    amountMinor: 49900,
    productId: SAMPLE_PRO_ID
  }, { fx: TEST_PHP_TO_USD_FX, nowMs: NOW_MS });

  const order = publicOrder({
    id: 'c'.repeat(40),
    plan: billingPlan(2),
    price: dual,
    display: dual.display,
    payment: dual.payment,
    fx: dual.fx,
    organizationName: 'Test High School',
    status: 'created',
    createdAtMs: NOW_MS,
    updatedAtMs: NOW_MS
  });

  assert.deepEqual(order.display, { currency: 'PHP', amountMinor: 49900 });
  assert.deepEqual(order.payment, { currency: 'USD', amountMinor: 873 });
  assert.equal(order.fx.source, 'test_fixture_fx');
  assert.equal(order.sandbox, true);
  assert.equal(order.paymentVerified, false);
});

test('14. pr.html embedded ep-checkout script parses cleanly without syntax errors', () => {
  const html = fs.readFileSync(new URL('../pr.html', import.meta.url), 'utf8');
  const match = html.match(/<script id="ep-checkout">([\s\S]*?)<\/script>/);
  assert.ok(match, 'ep-checkout script tag must exist');
  // Parse syntax only without executing DOM code
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'pr.html#ep-checkout' }));
  // Confirm required disclosure text and dual-currency helpers are present
  assert.ok(match[1].includes('Your payment will be processed in'));
  assert.ok(match[1].includes('Your payment provider may apply its own exchange rate or currency conversion fees.'));
  assert.ok(match[1].includes('function displayOf('));
  assert.ok(match[1].includes('function paymentOf('));
});

import { regionalPrice, loadRegionalPrice } from '../src/lib/regional-pricing.js';

const MOCK_ER_API_FX = {
  result: 'success',
  base_code: 'PHP',
  time_last_update_unix: Math.floor(NOW_MS / 1000),
  rates: { PHP: 1, USD: 0.0175, MYR: 0.078, JPY: 2.65 }
};

test('15. regionalPrice for PH retains PHP 24900 and attaches PHP->USD FX metadata (free plan omits fx)', () => {
  const ph1 = regionalPrice(1, 'PH', MOCK_ER_API_FX, null, NOW_MS);
  assert.equal(ph1.currency, 'PHP');
  assert.equal(ph1.amountMinor, 24900);
  assert.ok(ph1.fx);
  assert.equal(ph1.fx.from, 'PHP');
  assert.equal(ph1.fx.to, 'USD');
  assert.equal(ph1.fx.rate, 0.0175);
  assert.equal(ph1.fx.source, 'open.er-api.com');

  const dual = buildDualCurrencyPrice(ph1, { nowMs: NOW_MS });
  assert.deepEqual(dual.display, { currency: 'PHP', amountMinor: 24900 });
  assert.deepEqual(dual.payment, { currency: 'USD', amountMinor: 436 });

  const ph0 = regionalPrice(0, 'PH', MOCK_ER_API_FX, null, NOW_MS);
  assert.equal(ph0.amountMinor, 0);
  assert.equal(ph0.fx, undefined);
});

test('16. regionalPrice attaches cross-rate FX for unsupported MYR and omits FX for supported USD', () => {
  const my1 = regionalPrice(1, 'MY', MOCK_ER_API_FX, null, NOW_MS);
  assert.equal(my1.currency, 'MYR');
  assert.ok(my1.fx);
  assert.equal(my1.fx.from, 'MYR');
  assert.equal(my1.fx.to, 'USD');
  assert.equal(my1.fx.rate, 0.0175 / 0.078);

  const us1 = regionalPrice(1, 'US', MOCK_ER_API_FX, null, NOW_MS);
  assert.equal(us1.currency, 'USD');
  assert.equal(us1.fx, undefined);
});

test('17. loadRegionalPrice uses redirect:manual and rejects 3xx without Cloudflare redirect:error crash', async () => {
  const originalFetch = globalThis.fetch;
  let capturedRedirect = null;
  globalThis.fetch = async (_url, opts) => {
    capturedRedirect = opts?.redirect;
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/' } });
  };
  try {
    await assert.rejects(() => loadRegionalPrice(1, 'PH'), /PRICING_PROVIDER_UNEXPECTED_REDIRECT/);
    assert.equal(capturedRedirect, 'manual');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
