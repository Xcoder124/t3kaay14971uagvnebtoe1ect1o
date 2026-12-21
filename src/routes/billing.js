import { buildSetWrite, firestoreCommit, firestoreGet, verifyFirebaseIdToken } from '../lib/firebase.js';
import { checkRateLimitKV, getClientIp } from '../middleware/auth.js';
import {
  billingConfig, billingPlan, errorResponse, paddleSandboxRequest, priceIdFor,
  publicOrder, transactionMatchesOrder, validatePaddlePrice, verifyPaddleSignature
} from '../lib/billing-core.js';

const ORDER_COLLECTION = 'billing_sandbox_orders';
const EVENT_COLLECTION = 'billing_sandbox_events';
const ENTITLEMENT_COLLECTION = 'billing_sandbox_entitlements';
const MAX_BODY = 8192;
const ts = () => Date.now();
const isId = s => /^[a-f0-9-]{36}$/i.test(String(s || ''));
const isPaddleTx = s => /^txn_[a-z0-9]{26}$/.test(String(s || ''));
const doc = id => `${ORDER_COLLECTION}/${id}`;
const eventDoc = id => `${EVENT_COLLECTION}/${id}`;
const entDoc = id => `${ENTITLEMENT_COLLECTION}/${id}`;

async function jsonLimited(c) {
  const length = Number(c.req.header('content-length') || 0);
  if (length > MAX_BODY) throw new Error('BILLING_BODY_TOO_LARGE');
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) throw new Error('BILLING_BODY_TOO_LARGE');
  try { return JSON.parse(raw); } catch { throw new Error('BILLING_INVALID_JSON'); }
}
async function customer(c, next) {
  const token = String(c.req.header('authorization') || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return errorResponse(c, 'BILLING_AUTH_REQUIRED', 401);
  try {
    const u = await verifyFirebaseIdToken(c.env, token);
    if (!u?.uid || u.disabled || !u.email || u.emailVerified !== true) return errorResponse(c, 'BILLING_VERIFIED_ACCOUNT_REQUIRED', 403);
    c.set('billingCustomer', { uid: u.uid, email: u.email });
    return next();
  } catch { return errorResponse(c, 'BILLING_AUTH_INVALID', 401); }
}
async function guardWrites(c, next) {
  const rl = await checkRateLimitKV(c.env, `billing:${getClientIp(c)}`, 12, 60, { shared: true });
  if (rl.limited) return errorResponse(c, 'BILLING_RATE_LIMIT', 429);
  return next();
}
async function quote(env, planId) {
  const plan = billingPlan(planId);
  if (!plan) throw new Error('BILLING_PLAN_INVALID');
  if (plan.id === 0) return { plan, price: { amountMinor: 0, currency: 'PHP', priceId: null } };
  const config = billingConfig(env);
  const priceId = priceIdFor(config, plan);
  const paddlePrice = await paddleSandboxRequest(env, `/prices/${priceId}`);
  return { plan, price: validatePaddlePrice(paddlePrice, priceId) };
}
function respondErr(c, err) {
  const code = err?.message || 'BILLING_UNAVAILABLE';
  const map = { BILLING_PLAN_INVALID: 400, BILLING_BODY_TOO_LARGE: 413, BILLING_INVALID_JSON: 400,
    BILLING_SANDBOX_ONLY: 503, BILLING_NOT_CONFIGURED: 503, BILLING_PRICE_CONFIG_INVALID: 503,
    BILLING_PRICE_NOT_CONFIGURED: 503, BILLING_INVALID_PRICE: 503, PADDLE_UPSTREAM_UNAVAILABLE: 502 };
  console.error('[BILLING]', code);
  return errorResponse(c, map[code] ? code : 'BILLING_UNAVAILABLE', map[code] || 503);
}
function assertOwned(order, user) { return order && order.uid === user.uid && order.environment === 'sandbox'; }

export function registerBillingRoutes(app) {
  app.get('/api/billing/config', customer, c => {
    try {
      billingConfig(c.env);
      const token = String(c.env.PADDLE_SANDBOX_CLIENT_TOKEN || '');
      if (!token.startsWith('test_')) return errorResponse(c, 'BILLING_CLIENT_TOKEN_NOT_CONFIGURED', 503);
      return c.json({ environment: 'sandbox', clientToken: token });
    } catch (err) { return respondErr(c, err); }
  });

  // Public catalog from Paddle. Auth is enforced so it cannot be used for uncontrolled price scraping.
  app.get('/api/billing/quote', customer, async c => {
    try {
      const id = Number(c.req.query('planId'));
      if (!Number.isInteger(id)) return errorResponse(c, 'BILLING_PLAN_INVALID');
      return c.json({ ...(await quote(c.env, id)), environment: 'sandbox',
        note: 'Actual checkout taxes and localized totals are calculated by Paddle.' });
    } catch (err) { return respondErr(c, err); }
  });

  app.post('/api/billing/orders', customer, guardWrites, async c => {
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const planId = body?.planId;
    const organizationName = String(body?.organizationName || '').trim();
    const idempotencyKey = String(body?.idempotencyKey || '');
    if (!billingPlan(planId) || organizationName.length < 3 || organizationName.length > 140 || !/^[\p{L}\p{M}\p{N} _.'&()\-/]+$/u.test(organizationName) || !isId(idempotencyKey)) {
      return errorResponse(c, 'BILLING_ORDER_INVALID');
    }
    const user = c.get('billingCustomer');
    // Namespace request keys by user identity. Firestore create precondition prevents duplicate orders.
    const id = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${user.uid}:${idempotencyKey}`))
      .then(bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 40));
    const path = doc(id);
    try {
      const existing = await firestoreGet(c.env, path);
      if (existing) {
        if (!assertOwned(existing, user) || existing.plan.id !== planId || existing.organizationName !== organizationName) return errorResponse(c, 'BILLING_IDEMPOTENCY_CONFLICT', 409);
        return c.json({ order: publicOrder(existing) });
      }
      const { plan, price } = await quote(c.env, planId);
      const now = ts();
      const order = { id, uid: user.uid, email: user.email, plan, price, organizationName,
        environment: 'sandbox', status: plan.id === 0 ? 'free_pending_review' : 'created',
        createdAtMs: now, updatedAtMs: now };
      await firestoreCommit(c.env, [buildSetWrite(c.env, path, order, { merge: false, currentDocument: { exists: false } })]);
      return c.json({ order: publicOrder(order) }, 201);
    } catch (err) {
      // A competing retry may already have committed; never return someone else's order.
      const existing = await firestoreGet(c.env, path).catch(() => null);
      if (existing && assertOwned(existing, user) && existing.plan.id === planId && existing.organizationName === organizationName) return c.json({ order: publicOrder(existing) });
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/checkout', customer, guardWrites, async c => {
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const id = body?.orderId;
    if (!/^[a-f0-9]{40}$/.test(String(id || ''))) return errorResponse(c, 'BILLING_ORDER_INVALID');
    const user = c.get('billingCustomer');
    try {
      const raw = await firestoreGet(c.env, doc(id), { raw: true });
      const order = await firestoreGet(c.env, doc(id));
      if (!raw || !assertOwned(order, user)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      if (order.plan.id === 0) return errorResponse(c, 'BILLING_FREE_PLAN_NO_CHECKOUT', 409);
      if (order.status === 'paid') return errorResponse(c, 'BILLING_ALREADY_PAID', 409);
      if (order.transactionId) return c.json({ order: publicOrder(order), transactionId: order.transactionId, checkoutUrl: order.checkoutUrl || null });
      // Paddle does not guarantee client-supplied idempotency keys. Never blindly recreate
      // a transaction if the first create request timed out after Paddle accepted it.
      if (order.status === 'checkout_pending') return errorResponse(c, 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED', 409);
      if (!['created', 'checkout_pending'].includes(order.status)) return errorResponse(c, 'BILLING_ORDER_NOT_PAYABLE', 409);
      // Compare current catalog price with the immutable order quote.
      const fresh = await quote(c.env, order.plan.id);
      if (fresh.price.priceId !== order.price.priceId || fresh.price.amountMinor !== order.price.amountMinor || fresh.price.currency !== order.price.currency) return errorResponse(c, 'BILLING_PRICE_CHANGED', 409);
      const now = ts();
      await firestoreCommit(c.env, [buildSetWrite(c.env, doc(id), { status: 'checkout_pending', updatedAtMs: now },
        { currentDocument: { updateTime: raw.updateTime } })]);
      const tx = await paddleSandboxRequest(c.env, '/transactions', {
        method: 'POST',
        body: { collection_mode: 'automatic', items: [{ price_id: order.price.priceId, quantity: 1 }],
          custom_data: { eboto_order_id: id, eboto_uid: user.uid, eboto_plan: order.plan.code, eboto_environment: 'sandbox' } }
      });
      if (!transactionMatchesOrder(tx, order)) throw new Error('PADDLE_TRANSACTION_MISMATCH');
      // Durable transaction link. Webhook may arrive early; webhook retries are safe until this link exists.
      await firestoreCommit(c.env, [buildSetWrite(c.env, doc(id),
        { transactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', updatedAtMs: ts() })]);
      const updated = { ...order, transactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', updatedAtMs: ts() };
      return c.json({ order: publicOrder(updated), transactionId: tx.id, checkoutUrl: tx.checkout?.url || null });
    } catch (err) { return respondErr(c, err); }
  });

  app.get('/api/billing/orders/:id', customer, async c => {
    const id = c.req.param('id');
    if (!/^[a-f0-9]{40}$/.test(id)) return errorResponse(c, 'BILLING_ORDER_INVALID');
    try {
      const order = await firestoreGet(c.env, doc(id));
      if (!assertOwned(order, c.get('billingCustomer'))) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      return c.json({ order: publicOrder(order) });
    } catch (err) { return respondErr(c, err); }
  });

  app.get('/api/billing/entitlements', customer, async c => {
    const orderId = c.req.query('orderId');
    if (!/^[a-f0-9]{40}$/.test(String(orderId || ''))) return errorResponse(c, 'BILLING_ORDER_INVALID');
    try {
      const order = await firestoreGet(c.env, doc(orderId));
      if (!assertOwned(order, c.get('billingCustomer'))) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      const entitlement = await firestoreGet(c.env, entDoc(orderId));
      return c.json({ active: entitlement?.state === 'sandbox_paid', sandbox: true,
        entitlement: entitlement?.state === 'sandbox_paid' ? { orderId, plan: order.plan, state: entitlement.state, issuedAtMs: entitlement.issuedAtMs } : null });
    } catch (err) { return respondErr(c, err); }
  });

  // In Paddle, the webhook (not the browser redirect) is the only successful-payment authority.
  app.post('/api/billing/webhooks/paddle', async c => {
    try { billingConfig(c.env); } catch { return errorResponse(c, 'BILLING_NOT_CONFIGURED', 503); }
    if (Number(c.req.header('content-length') || 0) > 512000) return errorResponse(c, 'BILLING_BODY_TOO_LARGE', 413);
    const raw = await c.req.text();
    if (raw.length > 512000 || !await verifyPaddleSignature(raw, c.req.header('paddle-signature'), c.env.PADDLE_SANDBOX_WEBHOOK_SECRET)) {
      return errorResponse(c, 'BILLING_WEBHOOK_INVALID', 401);
    }
    let event;
    try { event = JSON.parse(raw); } catch { return errorResponse(c, 'BILLING_INVALID_JSON'); }
    const eventId = String(event?.event_id || '');
    const eventType = String(event?.event_type || '');
    if (!/^evt_[a-z0-9]{26}$/.test(eventId) || !eventType) return errorResponse(c, 'BILLING_WEBHOOK_INVALID');
    // Ignore unrelated events, but still record them? Avoid writes for unrelated event volume.
    if (!['transaction.completed', 'transaction.canceled', 'transaction.past_due', 'adjustment.updated'].includes(eventType)) return c.json({ ok: true, ignored: true });
    try {
      if (await firestoreGet(c.env, eventDoc(eventId))) return c.json({ ok: true, duplicate: true });
      const eventTxId = eventType.startsWith('adjustment.') ? event?.data?.transaction_id : event?.data?.id;
      if (!isPaddleTx(eventTxId)) return errorResponse(c, 'BILLING_WEBHOOK_INVALID');
      // Verify provider truth rather than trusting webhook's custom_data or browser-provided tx ID.
      const tx = await paddleSandboxRequest(c.env, `/transactions/${eventTxId}`);
      const orderId = tx?.custom_data?.eboto_order_id;
      if (!/^[a-f0-9]{40}$/.test(String(orderId || ''))) return c.json({ ok: true, ignored: true });
      const orderRaw = await firestoreGet(c.env, doc(orderId), { raw: true });
      const order = await firestoreGet(c.env, doc(orderId));
      if (!order || !orderRaw || !transactionMatchesOrder(tx, order) || order.transactionId !== tx.id || order.environment !== 'sandbox') {
        return errorResponse(c, 'BILLING_WEBHOOK_ORDER_MISMATCH', 409);
      }
      const now = ts();
      const writes = [buildSetWrite(c.env, eventDoc(eventId), { eventId, eventType, orderId, transactionId: tx.id, receivedAtMs: now },
        { merge: false, currentDocument: { exists: false } })];
      let state = order.status;
      if (eventType === 'transaction.completed' && tx.status === 'completed' && order.status !== 'refund_review') {
        state = 'paid';
        writes.push(buildSetWrite(c.env, entDoc(orderId), {
          orderId, uid: order.uid, planId: order.plan.id, institutionName: order.organizationName,
          state: 'sandbox_paid', transactionId: tx.id, issuedAtMs: now, environment: 'sandbox'
        }, { merge: false }));
      } else if (eventType === 'adjustment.updated' && event.data?.action === 'refund' && event.data?.status === 'approved') {
        // Refunds require operator verification before any real provisioning. Suspend sandbox access immediately.
        state = 'refund_review';
        writes.push(buildSetWrite(c.env, entDoc(orderId), { state: 'refund_review', updatedAtMs: now }, { merge: true }));
      } else if (['transaction.canceled', 'transaction.past_due'].includes(eventType) && ['created', 'checkout_pending', 'checkout_ready', 'payment_failed'].includes(order.status)) {
        state = eventType === 'transaction.canceled' ? 'canceled' : 'payment_failed';
      }
      if (state !== order.status) writes.push(buildSetWrite(c.env, doc(orderId), { status: state, updatedAtMs: now },
        { currentDocument: { updateTime: orderRaw.updateTime } }));
      await firestoreCommit(c.env, writes);
      return c.json({ ok: true });
    } catch (err) {
      // Firestore preconditions also deduplicate concurrent deliveries. Check before signaling retry.
      if (await firestoreGet(c.env, eventDoc(eventId)).catch(() => null)) return c.json({ ok: true, duplicate: true });
      console.error('[BILLING WEBHOOK]', err?.message || err);
      return errorResponse(c, 'BILLING_WEBHOOK_RETRY', 503);
    }
  });
}
