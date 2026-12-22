// Updated from PAY-003 to align with the PAY-004 dual-currency external-tax
// contract while preserving all original correctness & security assertions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { regionalPrice } from '../src/lib/regional-pricing.js';
import { buildDualCurrencyPrice } from '../src/lib/payment-currency.js';
import {
  billingPlan,
  regionalItem,
  previewTotals,
  completedMatches,
  publicOrder,
  billingConfig,
} from '../src/lib/billing-core.js';

const now = Date.UTC(2026, 11, 21);
const fx = { result: 'success', base_code: 'PHP', time_last_update_unix: now / 1000, rates: { USD: 0.015577, JPY: 2.7 } };
const ppp = { values: { PPPEX: { PHL: { 2026: 20 }, USA: { 2026: 1.04 } } } };
const plan = billingPlan(2);
// PAY-004: PH retains PHP 49900 display amount and settles in Paddle-supported USD.
const basePh = regionalPrice(2, 'PH', fx, null, now);
const price = buildDualCurrencyPrice({ ...basePh, productId: 'pro_' + 'a'.repeat(26) }, { fx: basePh.fx, nowMs: now });
const paymentMinor = String(price.payment.amountMinor);
const order = {
  id: 'a'.repeat(40),
  uid: 'u1',
  plan,
  price,
  status: 'checkout_ready',
  environment: 'sandbox',
};
const tx = {
  id: 'txn_' + 'b'.repeat(26),
  status: 'completed',
  currency_code: price.payment.currency,
  collection_mode: 'automatic',
  custom_data: {
    eboto_order_id: order.id,
    eboto_uid: 'u1',
    eboto_plan: 'standard',
    eboto_environment: 'sandbox',
  },
  items: [regionalItem(plan, price)],
  details: {
    totals: {
      currency_code: price.payment.currency,
      subtotal: paymentMinor,
      tax: '0',
      discount: '0',
      total: paymentMinor,
      balance: '0',
      credit: '0',
    },
  },
};

test('PH amounts and maximum-only plan capacities preserved', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => regionalPrice(i, 'PH', fx, null, now).amountMinor), [0, 24900, 49900, 99900, 199900]);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => billingPlan(i).maxRegisteredVoters), [50, 1000, 3500, 7000, 15000]);
  assert.equal('minVoters' in plan, false);
});

test('PPP factor and rounding match original mathematical formula', () => {
  const r = regionalPrice(2, 'US', fx, ppp, now);
  const factor = Math.sqrt(1.04 / 20 / 0.015577);
  assert.equal(r.factor, factor);
  assert.equal(r.source, 'ppp');
  assert.equal(r.amountMinor, 1400);
});

test('FX fallback is explicit and stale data is rejected', () => {
  assert.equal(regionalPrice(2, 'US', fx, null, now).source, 'fx');
  assert.throws(() => regionalPrice(2, 'US', fx, null, now + 8 * 86400000), /FX_UNAVAILABLE/);
  assert.throws(() => regionalPrice(2, '__proto__', fx, null, now), /REGION_INVALID/);
});

test('regional paid tiers strictly increase even at small exchange rate', () => {
  const tiny = { ...fx, rates: { USD: 0.00001 } };
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => regionalPrice(i, 'US', tiny, null, now).amountMinor), [0, 100, 200, 300, 400]);
});

test('currency minor units and no commercial minimum', () => {
  const r = regionalPrice(1, 'JP', fx, null, now);
  assert.equal(r.currency, 'JPY');
  assert.equal(r.amountMinor, 669);
  assert.equal(publicOrder({ ...order, plan: { ...plan, minVoters: 1001 } }).plan.minVoters, undefined);
});

test('one item with strict quantity limits, external tax, and Paddle-supported settlement currency', () => {
  assert.equal(tx.items.length, 1);
  assert.equal(tx.items[0].quantity, 1);
  assert.deepEqual(tx.items[0].price.quantity, { minimum: 1, maximum: 1 });
  assert.equal(tx.items[0].price.tax_mode, 'external');
  assert.equal(tx.items[0].price.unit_price.currency_code, 'USD');
  // Obsolete direct PHP settlement must still be rejected
  assert.throws(() => regionalItem(plan, { ...price, payment: { ...price.payment, currency: 'PHP' }, currency: 'PHP' }), /BILLING_UNSUPPORTED_PAYMENT_CURRENCY/);
});

test('preview accepts consistent totals and rejects changed currency, amount and discount', () => {
  assert.deepEqual(previewTotals(tx, price), {
    currency: price.payment.currency,
    subtotalMinor: price.payment.amountMinor,
    taxMinor: 0,
    totalMinor: price.payment.amountMinor,
    taxMode: 'external',
    payment: {
      currency: price.payment.currency,
      subtotalMinor: price.payment.amountMinor,
      taxMinor: 0,
      totalMinor: price.payment.amountMinor,
    },
    display: {
      currency: 'PHP',
      subtotalMinor: 49900,
      taxMinor: 0,
      totalMinor: 49900,
    },
  });
  for (const patch of [{ currency_code: 'EUR' }, { total: String(price.payment.amountMinor - 1) }, { discount: '1' }]) {
    assert.throws(() => previewTotals({ ...tx, details: { totals: { ...tx.details.totals, ...patch } } }, price), /PRICE_MISMATCH/);
  }
});

test('completed transactions reject price, product, currency, quantity, status, identity and balance tampering', () => {
  assert.equal(completedMatches(tx, order), true);
  const i = tx.items[0];
  for (const v of [
    { ...tx, status: 'paid' },
    { ...tx, currency_code: 'EUR' },
    { ...tx, custom_data: { ...tx.custom_data, eboto_uid: 'u2' } },
    { ...tx, items: [{ ...i, quantity: 2 }] },
    { ...tx, items: [{ ...i, price: { ...i.price, product_id: 'pro_' + 'f'.repeat(26) } }] },
    { ...tx, items: [{ ...i, price: { ...i.price, unit_price: { amount: '1', currency_code: price.payment.currency } } }] },
    { ...tx, details: { totals: { ...tx.details.totals, balance: '1' } } },
  ]) {
    assert.equal(completedMatches(v, order), false);
  }
});

test('live mode rejects before network access', () => {
  assert.throws(() => billingConfig({ PADDLE_ENVIRONMENT: 'production' }), /SANDBOX_ONLY/);
});
