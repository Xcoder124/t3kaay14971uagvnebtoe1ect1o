import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { billingPlan, billingConfig, priceIdFor, validatePaddlePrice, transactionMatchesOrder, verifyPaddleSignature, publicOrder } from '../src/lib/billing-core.js';

globalThis.crypto ??= webcrypto;
const priceId = 'pri_' + 'a'.repeat(26);
const txId = 'txn_' + 'b'.repeat(26);
const order = { id: '42'.repeat(20), uid: 'customer-7', email: 'test@example.org',
  plan: billingPlan(2), price: { priceId, amountMinor: 49900, currency: 'PHP' },
  organizationName: 'School Example', status: 'created', environment: 'sandbox', createdAtMs: 1, updatedAtMs: 1 };
const tx = { id: txId, collection_mode: 'automatic', status: 'completed', currency_code: 'USD',
  custom_data: { eboto_order_id: order.id, eboto_uid: order.uid, eboto_plan: 'standard', eboto_environment: 'sandbox' },
  items: [{ price: { id: priceId }, quantity: 1 }] };

test('plan catalogue fixed and never inferred from a client price', () => {
  assert.equal(billingPlan(3).maxVoters, 7000);
  assert.equal(billingPlan('3'), null);
  assert.equal(billingPlan(999), null);
});
test('configuration rejects live Paddle and invalid mapping', () => {
  assert.throws(() => billingConfig({ PADDLE_ENVIRONMENT: 'live' }), /SANDBOX_ONLY/);
  const cfg = billingConfig({ PADDLE_SANDBOX_API_KEY: 'secret', PADDLE_SANDBOX_WEBHOOK_SECRET: 'hook', PADDLE_SANDBOX_PRICE_IDS: JSON.stringify({ standard: priceId }) });
  assert.equal(priceIdFor(cfg, billingPlan(2)), priceId);
  assert.throws(() => priceIdFor(cfg, billingPlan(4)), /NOT_CONFIGURED/);
});
test('server verifies Paddle catalog product is an active one-time price', () => {
  assert.deepEqual(validatePaddlePrice({ id: priceId, status: 'active', billing_cycle: null, unit_price: { amount: '49900', currency_code: 'PHP' } }, priceId), { priceId, amountMinor: 49900, currency: 'PHP' });
  assert.throws(() => validatePaddlePrice({ id: priceId, status: 'active', billing_cycle: { interval: 'month' }, unit_price: { amount: '49900', currency_code: 'PHP' } }, priceId), /INVALID_PRICE/);
  assert.throws(() => validatePaddlePrice({ id: priceId, status: 'active', billing_cycle: null, unit_price: { amount: '0', currency_code: 'PHP' } }, priceId), /INVALID_PRICE/);
});
test('transaction must match stored UID, order ID, plan, quantity and price; localized currency is allowed', () => {
  assert.equal(transactionMatchesOrder(tx, order), true);
  assert.equal(transactionMatchesOrder({ ...tx, items: [{ price: { id: priceId }, quantity: 2 }] }, order), false);
  assert.equal(transactionMatchesOrder({ ...tx, custom_data: { ...tx.custom_data, eboto_uid: 'attacker' } }, order), false);
  assert.equal(transactionMatchesOrder({ ...tx, collection_mode: 'manual' }, order), false);
});
test('webhook uses raw body, rejects tampering and expired timestamp', async () => {
  const raw = '{"event_type":"transaction.completed"}';
  const secret = 'pdl_ntfset_mock_secret';
  const seconds = Math.floor(Date.now()/1000);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${seconds}:${raw}`)));
  const hex = [...bytes].map(v => v.toString(16).padStart(2, '0')).join('');
  assert.equal(await verifyPaddleSignature(raw, `ts=${seconds};h1=${hex}`, secret), true);
  assert.equal(await verifyPaddleSignature(raw + ' ', `ts=${seconds};h1=${hex}`, secret), false);
  assert.equal(await verifyPaddleSignature(raw, `ts=${seconds};h1=${hex}`, secret, Date.now() + 500000), false);
  assert.equal(await verifyPaddleSignature(raw, `ts=${seconds};h1=${'0'.repeat(64)}`, secret), false);
});
test('public order cannot disclose customer UID or email', () => {
  const result = publicOrder(order);
  assert.equal(result.uid, undefined);
  assert.equal(result.email, undefined);
  assert.equal(result.paymentVerified, false);
  assert.equal(result.environment, 'sandbox');
});
