// PAY-002: one-time institutional orders, deliberately restricted to Paddle SANDBOX.
const PLANS = Object.freeze([
  { id: 0, code: 'free', name: 'Free', minVoters: 1, maxVoters: 50 },
  { id: 1, code: 'essential', name: 'Essential', minVoters: 51, maxVoters: 1000 },
  { id: 2, code: 'standard', name: 'Standard', minVoters: 1001, maxVoters: 3500 },
  { id: 3, code: 'professional', name: 'Professional', minVoters: 3501, maxVoters: 7000 },
  { id: 4, code: 'institutional', name: 'Institutional', minVoters: 7001, maxVoters: 15000 }
]);
export function billingPlan(input) {
  if (!Number.isInteger(input)) return null;
  return PLANS[input] || null;
}
export function billingConfig(env) {
  // Never allow accidental real charges with this implementation.
  if (String(env.PADDLE_ENVIRONMENT || 'sandbox').toLowerCase() !== 'sandbox') throw new Error('BILLING_SANDBOX_ONLY');
  if (!env.PADDLE_SANDBOX_API_KEY || !env.PADDLE_SANDBOX_WEBHOOK_SECRET) throw new Error('BILLING_NOT_CONFIGURED');
  let ids;
  try { ids = JSON.parse(env.PADDLE_SANDBOX_PRICE_IDS || '{}'); } catch { throw new Error('BILLING_PRICE_CONFIG_INVALID'); }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) throw new Error('BILLING_PRICE_CONFIG_INVALID');
  return { ids, baseUrl: 'https://sandbox-api.paddle.com' };
}
export function priceIdFor(config, plan) {
  const id = config.ids[plan.code] || config.ids[String(plan.id)];
  if (!/^pri_[a-z0-9]{26}$/.test(String(id || ''))) throw new Error('BILLING_PRICE_NOT_CONFIGURED');
  return id;
}
export function validatePaddlePrice(price, expectedId) {
  if (!price || price.id !== expectedId || price.status !== 'active' || price.billing_cycle !== null || !price.unit_price) throw new Error('BILLING_INVALID_PRICE');
  const { amount, currency_code: currency } = price.unit_price;
  if (!/^\d+$/.test(String(amount)) || !/^[A-Z]{3}$/.test(String(currency)) || BigInt(amount) <= 0n || BigInt(amount) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('BILLING_INVALID_PRICE');
  return { priceId: expectedId, amountMinor: Number(amount), currency };
}
export async function paddleSandboxRequest(env, path, options = {}) {
  const { baseUrl } = billingConfig(env);
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers: { Authorization: `Bearer ${env.PADDLE_SANDBOX_API_KEY}`, 'Content-Type': 'application/json', ...(options.idempotencyKey ? { 'Paddle-Idempotency-Key': options.idempotencyKey } : {}) },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(12000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.data) {
    const error = new Error('PADDLE_UPSTREAM_UNAVAILABLE');
    error.status = response.status;
    throw error;
  }
  return body.data;
}
export function transactionMatchesOrder(tx, order) {
  const meta = tx?.custom_data;
  const items = tx?.items;
  return Boolean(tx && /^txn_[a-z0-9]{26}$/.test(tx.id || '') &&
    meta?.eboto_order_id === order.id && meta?.eboto_uid === order.uid &&
    meta?.eboto_plan === order.plan.code && meta?.eboto_environment === 'sandbox' &&
    tx.collection_mode === 'automatic' && Array.isArray(items) && items.length === 1 &&
    items[0].price?.id === order.price.priceId && items[0].quantity === 1);
  // Catalog price IDs remain stable even when Paddle localizes checkout currency.
}
function validHex(hex) { return /^[a-f0-9]{64}$/i.test(hex); }
export async function verifyPaddleSignature(raw, header, secret, nowMs = Date.now()) {
  if (typeof raw !== 'string' || !header || !secret) return false;
  const attributes = Object.fromEntries(String(header).split(';').map(part => part.trim().split(/=(.*)/s).slice(0, 2)).filter(part => part.length === 2));
  const ts = attributes.ts;
  const signatures = String(header).split(';').filter(p => p.trim().startsWith('h1=')).map(p => p.trim().slice(3));
  if (!/^\d{10}$/.test(String(ts || '')) || Math.abs(nowMs / 1000 - Number(ts)) > 300 || raw.length > 512000 || !signatures.length) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}:${raw}`)));
  const expected = [...signature].map(x => x.toString(16).padStart(2, '0')).join('');
  // Byte-wise constant-work comparison; never short-circuit on a mismatched byte.
  return signatures.some(value => {
    if (!validHex(value)) return false;
    let mismatch = 0;
    for (let i = 0; i < 64; i++) mismatch |= expected.charCodeAt(i) ^ value.toLowerCase().charCodeAt(i);
    return mismatch === 0;
  });
}
export function publicOrder(order) {
  return {
    id: order.id, plan: order.plan, organizationName: order.organizationName,
    status: order.status, price: order.price, transactionId: order.transactionId || null,
    createdAtMs: order.createdAtMs, updatedAtMs: order.updatedAtMs,
    environment: 'sandbox', paymentVerified: order.status === 'paid',
    // These are only sandbox receipts; never claim legal invoice issuance.
    sandbox: true
  };
}
export function errorResponse(c, code, status = 400) {
  return c.json({ error: code.replaceAll('_', ' ').toLowerCase(), code }, status);
}
