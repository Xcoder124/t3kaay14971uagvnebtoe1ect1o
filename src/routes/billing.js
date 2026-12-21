import { buildSetWrite, firestoreCommit, firestoreGet, verifyFirebaseIdToken } from '../lib/firebase.js';
import { loadRegionalPrice, PRICING_VERSION } from '../lib/regional-pricing.js';
import { checkRateLimitKV, getClientIp } from '../middleware/auth.js';
import {
  billingConfig, billingPlan, errorResponse, paddleSandboxRequest, priceIdFor,
  publicOrder, transactionMatchesOrder, verifyPaddleSignature, productIdFor, regionalItem, previewTotals, completedMatches,
  diagnoseTransactionMismatch, diagnoseCompletedMismatch, extractSettledTotals
} from '../lib/billing-core.js';
import {
  DEFAULT_FALLBACK_PAYMENT_CURRENCY,
  assertValidFxMeta,
  buildDualCurrencyPrice,
  isPaddleSupportedCurrency,
  resolveOrderPayment
} from '../lib/payment-currency.js';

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
// Decode the same Firestore snapshot used for optimistic concurrency.
function decodeValue(v) {
  if (!v || typeof v !== 'object') throw Error('BILLING_DOCUMENT_INVALID');
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, decodeValue(x)]));
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  throw Error('BILLING_DOCUMENT_INVALID');
}
const decode = raw => raw ? Object.fromEntries(Object.entries(raw.fields || {}).map(([k, v]) => [k, decodeValue(v)])) : null;
const quoteDoc = id => 'billing_sandbox_quotes/' + id;

/**
 * Fetches a live FX rate for converting an unsupported display currency (e.g. PHP)
 * into a Paddle-supported payment currency (default USD).
 * Never uses hardcoded fallback rates; rejects redirects (Cloudflare Workers safe) and stale quotes.
 */
export async function loadFxRate(env, fromCurrency, toCurrency = DEFAULT_FALLBACK_PAYMENT_CURRENCY, fetchFn = fetch) {
  const fxUrl = String(env?.BILLING_FX_URL || '').trim();
  if (!fxUrl) throw new Error('BILLING_FX_UNAVAILABLE');

  let parsedUrl;
  try { parsedUrl = new URL(fxUrl); } catch { throw new Error('BILLING_FX_UNAVAILABLE'); }
  if (parsedUrl.protocol !== 'https:') throw new Error('BILLING_FX_UNAVAILABLE');

  const signal = AbortSignal.timeout(8000);
  const response = await fetchFn(parsedUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
    redirect: 'manual'
  });

  if (response.status >= 300 && response.status < 400) {
    const err = new Error('BILLING_FX_UNAVAILABLE');
    err.status = response.status;
    throw err;
  }
  if (!response.ok) throw new Error('BILLING_FX_UNAVAILABLE');

  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== 'object') throw new Error('BILLING_FX_UNAVAILABLE');

  const quotedAt = payload.quotedAt || payload.updatedAt || payload.date || payload.time_last_update_utc || null;
  const base = String(payload.base || payload.base_code || '').toUpperCase();
  const rates = payload.rates || payload.conversion_rates || null;
  if (!rates || typeof rates !== 'object') throw new Error('BILLING_FX_UNAVAILABLE');

  let rate = null;
  if (base === fromCurrency && Number.isFinite(Number(rates[toCurrency]))) {
    rate = Number(rates[toCurrency]);
  } else if (base === toCurrency && Number.isFinite(Number(rates[fromCurrency])) && Number(rates[fromCurrency]) > 0) {
    rate = 1 / Number(rates[fromCurrency]);
  } else if (Number.isFinite(Number(rates[fromCurrency])) && Number(rates[fromCurrency]) > 0 && Number.isFinite(Number(rates[toCurrency]))) {
    rate = Number(rates[toCurrency]) / Number(rates[fromCurrency]);
  }

  return assertValidFxMeta({
    from: fromCurrency,
    to: toCurrency,
    rate,
    source: payload.source || parsedUrl.hostname,
    quotedAt
  });
}

export async function quote(env, planId, country, deps = {}) {
  let stage = 'plan_validation';
  const regionalPriceLoader = deps.loadRegionalPrice || loadRegionalPrice;
  const fxLoader = deps.loadFxRate || loadFxRate;
  const paddleRequest = deps.paddleSandboxRequest || paddleSandboxRequest;
  const nowMs = deps.nowMs ?? Date.now();

  try {
    const plan = billingPlan(planId);
    if (!plan) throw Error('BILLING_PLAN_INVALID');

    stage = 'regional_pricing';
    const rawPrice = await regionalPriceLoader(planId, country, { env, origin: deps.origin || null });

    if (plan.id === 0) {
      const freePrice = buildDualCurrencyPrice(rawPrice, { nowMs });
      return {
        plan,
        price: freePrice,
        display: freePrice.display,
        payment: freePrice.payment,
        fx: null,
        preview: null
      };
    }

    stage = 'payment_currency_resolution';
    const targetCurrency = String(env.PADDLE_FALLBACK_PAYMENT_CURRENCY || DEFAULT_FALLBACK_PAYMENT_CURRENCY).toUpperCase();
    const displayCurrency = String(rawPrice?.display?.currency || rawPrice?.displayCurrency || rawPrice?.currency || '').toUpperCase();
    let fx = rawPrice?.fx || null;
    if (displayCurrency && !isPaddleSupportedCurrency(displayCurrency) && !fx) {
      fx = await fxLoader(env, displayCurrency, targetCurrency);
    }
    const price = buildDualCurrencyPrice(rawPrice, { targetCurrency, fx, nowMs });

    stage = 'billing_configuration';
    billingConfig(env);
    console.info('[BILLING_CONFIG_CHECK]', JSON.stringify({
      environment: env.PADDLE_ENVIRONMENT || 'sandbox',
      apiKeyPresent: Boolean(env.PADDLE_SANDBOX_API_KEY),
      webhookSecretPresent: Boolean(env.PADDLE_SANDBOX_WEBHOOK_SECRET),
      clientTokenPresent: Boolean(env.PADDLE_SANDBOX_CLIENT_TOKEN),
      productIdsPresent: Boolean(env.PADDLE_SANDBOX_PRODUCT_IDS),
      displayCurrency: price.display.currency,
      paymentCurrency: price.payment.currency,
      currencyConverted: price.currencyConverted
    }));

    stage = 'product_resolution';
    price.productId = productIdFor(env, plan);

    stage = 'paddle_preview';
    const result = await paddleRequest(
      env,
      '/transactions/preview',
      {
        method: 'POST',
        body: {
          items: [regionalItem(plan, price)],
          currency_code: price.payment.currency,
          address: { country_code: country }
        }
      }
    );

    stage = 'preview_validation';
    return {
      plan,
      price,
      display: price.display,
      payment: price.payment,
      fx: price.fx,
      preview: previewTotals(result, price)
    };

  } catch (err) {
    console.error('[BILLING_QUOTE_FAILURE]', JSON.stringify({
      stage,
      planId,
      country,
      errorType: err?.name || 'Error',
      internalCode: /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '')
        ? err.message
        : 'UNCLASSIFIED_ERROR',
      upstreamStatus: Number.isInteger(err?.status)
        ? err.status
        : null,
      timeoutFunctionAvailable:
        typeof AbortSignal !== 'undefined' &&
        typeof AbortSignal.timeout === 'function',
      fetchAvailable: typeof fetch === 'function',
      knownRuntimeError:
        err?.message === 'AbortSignal.timeout is not a function'
          ? 'ABORT_SIGNAL_TIMEOUT_UNSUPPORTED'
          : null
    }));

    throw err;
  }
}

async function verifyCompleted(env, tx, order, options = {}) {
  if (!completedMatches(tx, order)) {
    console.error('[BILLING_VERIFY_COMPLETED_MISMATCH]', JSON.stringify({
      reason: 'completed_matches_failed',
      orderId: order?.id || null,
      txId: tx?.id || null,
      ...diagnoseCompletedMismatch(tx, order)
    }));
    return false;
  }
  if (!order.price.version) return true;
  const embeddedCountry = tx?.address?.country_code;
  if (typeof embeddedCountry === 'string' && /^[A-Z]{2}$/.test(embeddedCountry)) {
    const ok = embeddedCountry === order.price.country;
    if (!ok) {
      console.error('[BILLING_VERIFY_COMPLETED_MISMATCH]', JSON.stringify({
        reason: 'country_mismatch',
        orderId: order?.id || null,
        txId: tx?.id || null,
        source: 'embedded',
        txCountry: embeddedCountry,
        expectedCountry: order.price.country
      }));
    }
    return ok;
  }
  if (!/^ctm_[a-z0-9]{26}$/.test(tx.customer_id || '') || !/^add_[a-z0-9]{26}$/.test(tx.address_id || '')) {
    console.error('[BILLING_VERIFY_COMPLETED_MISMATCH]', JSON.stringify({
      reason: 'missing_customer_or_address',
      orderId: order?.id || null,
      txId: tx?.id || null,
      hasCustomerId: /^ctm_[a-z0-9]{26}$/.test(tx.customer_id || ''),
      hasAddressId: /^add_[a-z0-9]{26}$/.test(tx.address_id || '')
    }));
    return false;
  }
  const address = await paddleSandboxRequest(env, '/customers/' + tx.customer_id + '/addresses/' + tx.address_id, options);
  const ok = address.country_code === order.price.country;
  if (!ok) {
    console.error('[BILLING_VERIFY_COMPLETED_MISMATCH]', JSON.stringify({
      reason: 'country_mismatch',
      orderId: order?.id || null,
      txId: tx?.id || null,
      source: 'address_api',
      txCountry: address?.country_code || null,
      expectedCountry: order.price.country
    }));
  }
  return ok;
}
function entitlementWrite(env, order, now) {
  return buildSetWrite(env, entDoc(order.id), { orderId: order.id, uid: order.uid, planId: order.plan.id, maxRegisteredVoters: order.plan.maxVoters, institutionName: order.organizationName, state: 'sandbox_paid', transactionId: order.transactionId, issuedAtMs: now, environment: 'sandbox' }, { merge: false });
}
function respondErr(c, err) {
  const code = err?.message || 'BILLING_UNAVAILABLE';
  const map = {
    BILLING_PLAN_INVALID: 400,
    BILLING_REGION_INVALID: 400,
    BILLING_QUOTE_EXPIRED: 409,
    BILLING_PRICE_MISMATCH: 409,
    BILLING_FX_UNAVAILABLE: 503,
    BILLING_PPP_UNAVAILABLE: 503,
    BILLING_UNSUPPORTED_PAYMENT_CURRENCY: 503,
    BILLING_PRODUCT_CONFIG_INVALID: 503,
    BILLING_BODY_TOO_LARGE: 413,
    BILLING_INVALID_JSON: 400,
    BILLING_SANDBOX_ONLY: 503,
    BILLING_NOT_CONFIGURED: 503,
    BILLING_PRICE_CONFIG_INVALID: 503,
    BILLING_PRICE_NOT_CONFIGURED: 503,
    BILLING_INVALID_PRICE: 503,
    PADDLE_UNEXPECTED_REDIRECT: 502,
    PADDLE_UPSTREAM_UNAVAILABLE: 502
  };
  console.error('[BILLING_DIAGNOSTIC]', JSON.stringify({
    route: c.req.path,
    method: c.req.method,
    errorType: err?.name || 'Error',
    internalCode: /^[A-Z][A-Z0-9_]{2,80}$/.test(code)
      ? code
      : 'UNCLASSIFIED_ERROR',
    upstreamStatus: Number.isInteger(err?.status)
      ? err.status
      : null,
    timestamp: new Date().toISOString()
  }));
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
  app.get('/api/billing/quote', customer, guardWrites, async c => {
    try {
      const input = c.req.query('planId'); const id = /^[0-4]$/.test(input || '') ? Number(input) : NaN;
      if (!Number.isInteger(id)) return errorResponse(c, 'BILLING_PLAN_INVALID');
      const origin = (() => { try { return new URL(c.req.url).origin; } catch { return null; } })();
      const rawCountry = String(c.req.query('country') || 'PH').trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(rawCountry)) return errorResponse(c, 'BILLING_REGION_INVALID', 400);
      const cfHeader = String(c.req.header('cf-ipcountry') || '').trim().toUpperCase();
      const edgeCountry = /^[A-Z]{2}$/.test(cfHeader) && !['XX', 'T1'].includes(cfHeader) ? cfHeader : null;
      const result = await quote(c.env, id, rawCountry, { origin });
      const quoteId = crypto.randomUUID().replaceAll('-', '');
      const expiresAt = new Date(ts() + 15 * 60 * 1000).toISOString();
      const record = { ...result, uid: c.get('billingCustomer').uid, expiresAt, environment: 'sandbox', consumed: false };
      await firestoreCommit(c.env, [buildSetWrite(c.env, quoteDoc(quoteId), record, { merge: false, currentDocument: { exists: false } })]);
      return c.json({ ...result, quoteId, expiresAt, edgeCountry, environment: 'sandbox' });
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
        if (!assertOwned(existing, user) || existing.plan.id !== planId || existing.organizationName !== organizationName || existing.quoteId !== body.quoteId) return errorResponse(c, 'BILLING_IDEMPOTENCY_CONFLICT', 409);
        return c.json({ order: publicOrder(existing) });
      }
      const quoteId = body?.quoteId;
      if (!/^[a-f0-9]{32}$/.test(quoteId || '')) throw Error('BILLING_QUOTE_EXPIRED');
      const snapshot = await firestoreGet(c.env, quoteDoc(quoteId), { raw: true });
      const q = decode(snapshot);
      if (!snapshot || !q || q.uid !== user.uid || q.environment !== 'sandbox' || q.plan.id !== planId || q.consumed || (planId !== 0 && q.price?.version !== PRICING_VERSION) || !(Date.parse(q.expiresAt) > ts())) throw Error('BILLING_QUOTE_EXPIRED');
      const { plan, price, preview, expiresAt } = q;
      const now = ts();
      const order = {
        id,
        quoteId,
        preview,
        expiresAt,
        uid: user.uid,
        email: user.email,
        plan,
        price,
        display: q.display || price?.display || null,
        payment: q.payment || price?.payment || null,
        fx: q.fx || price?.fx || null,
        organizationName,
        environment: 'sandbox',
        status: plan.id === 0 ? 'free_pending_review' : 'created',
        createdAtMs: now,
        updatedAtMs: now
      };
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, path, order, { merge: false, currentDocument: { exists: false } }),
        buildSetWrite(c.env, quoteDoc(quoteId), { consumed: true }, { currentDocument: { updateTime: snapshot.updateTime } })
      ]);
      return c.json({ order: publicOrder(order) }, 201);
    } catch (err) {
      // A competing retry may already have committed; never return someone else's order.
      const existing = await firestoreGet(c.env, path).catch(() => null);
      if (existing && assertOwned(existing, user) && existing.plan.id === planId && existing.organizationName === organizationName && existing.quoteId === body.quoteId) return c.json({ order: publicOrder(existing) });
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
      const order = decode(raw);
      if (!raw || !assertOwned(order, user)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      if (order.plan.id === 0) return errorResponse(c, 'BILLING_FREE_PLAN_NO_CHECKOUT', 409);
      if (order.status === 'paid') return errorResponse(c, 'BILLING_ALREADY_PAID', 409);
      if (['created', 'checkout_ready'].includes(order.status) && order.price.version !== PRICING_VERSION) return errorResponse(c, 'BILLING_QUOTE_EXPIRED', 409);
      if (order.transactionId && order.status === 'checkout_ready') return c.json({ order: publicOrder(order), transactionId: order.transactionId, checkoutUrl: order.checkoutUrl || null });
      // Paddle does not guarantee client-supplied idempotency keys. Never blindly recreate
      // a transaction if the first create request timed out after Paddle accepted it.
      if (order.status === 'checkout_pending') return errorResponse(c, 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED', 409);
      if (order.status !== 'created') return errorResponse(c, 'BILLING_ORDER_NOT_PAYABLE', 409);
      if (!order.price.version || !(Date.parse(order.expiresAt) > ts())) {
        await firestoreCommit(c.env, [buildSetWrite(c.env, doc(id), { status: 'expired', updatedAtMs: ts() }, { currentDocument: { updateTime: raw.updateTime } })]);
        return errorResponse(c, 'BILLING_QUOTE_EXPIRED', 409);
      }
      const payment = resolveOrderPayment(order);
      if (!isPaddleSupportedCurrency(payment.currency)) {
        return errorResponse(c, 'BILLING_UNSUPPORTED_PAYMENT_CURRENCY', 503);
      }
      const now = ts();
      await firestoreCommit(c.env, [buildSetWrite(c.env, doc(id), { status: 'checkout_pending', updatedAtMs: now },
        { currentDocument: { updateTime: raw.updateTime } })]);
      const tx = await paddleSandboxRequest(c.env, '/transactions', {
        method: 'POST',
        body: {
          collection_mode: 'automatic',
          currency_code: payment.currency,
          items: [regionalItem(order.plan, order.price)],
          custom_data: { eboto_order_id: id, eboto_uid: user.uid, eboto_plan: order.plan.code, eboto_environment: 'sandbox' }
        }
      });
      if (!transactionMatchesOrder(tx, order)) throw new Error('PADDLE_TRANSACTION_MISMATCH');
      // Durable transaction link. Webhook may arrive early; webhook retries are safe until this link exists.
      const locked = await firestoreGet(c.env, doc(id), { raw: true });
      if (decode(locked)?.status !== 'checkout_pending') throw Error('BILLING_ORDER_MISMATCH');
      await firestoreCommit(c.env, [buildSetWrite(c.env, doc(id),
        { transactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', updatedAtMs: ts() }, { currentDocument: { updateTime: locked.updateTime } })]);
      const updated = { ...order, transactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', updatedAtMs: ts() };
      return c.json({ order: publicOrder(updated), transactionId: tx.id, checkoutUrl: tx.checkout?.url || null });
    } catch (err) { return respondErr(c, err); }
  });

  app.post('/api/billing/reconcile', customer, guardWrites, async c => {
    let id;
    try {
      const body = await jsonLimited(c);
      id = body?.orderId;
      if (!/^[a-f0-9]{40}$/.test(id || '')) return errorResponse(c, 'BILLING_ORDER_INVALID');
      const raw = await firestoreGet(c.env, doc(id), { raw: true }), order = decode(raw);
      if (!raw || !assertOwned(order, c.get('billingCustomer'))) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      if (order.status === 'paid') {
        const entitlement = await firestoreGet(c.env, entDoc(id));
        return c.json({ order: publicOrder(order), entitlementActive: entitlement?.state === 'sandbox_paid' });
      }
      if (!order.price.version || !isPaddleTx(order.transactionId) || !['checkout_ready', 'checkout_pending', 'payment_failed'].includes(order.status)) {
        return c.json({ order: publicOrder(order) });
      }
      const tx = await paddleSandboxRequest(c.env, `/transactions/${order.transactionId}?include=address`, { timeoutMs: 6000 });
      const [verified, adjustments] = await Promise.all([
        verifyCompleted(c.env, tx, order, { timeoutMs: 5000 }),
        paddleSandboxRequest(c.env, '/adjustments?transaction_id=' + order.transactionId, { timeoutMs: 5000 })
      ]);
      if (!verified) return c.json({ order: publicOrder(order) });
      // Refuse to grant on any adjustment; signed refund handling remains authoritative.
      if (!Array.isArray(adjustments) || adjustments.length) return c.json({ order: publicOrder(order) });
      const now = ts();
      const settledTotals = extractSettledTotals(tx);
      const paidPatch = { status: 'paid', updatedAtMs: now, ...(settledTotals ? { settledTotals } : {}) };
      try {
        await firestoreCommit(c.env, [
          buildSetWrite(c.env, doc(id), paidPatch, { currentDocument: { updateTime: raw.updateTime } }),
          entitlementWrite(c.env, order, now)
        ]);
        return c.json({ order: publicOrder({ ...order, ...paidPatch }), entitlementActive: true });
      } catch (commitErr) {
        // Webhook may have concurrently committed the same order as paid; re-read instead of failing.
        const [latestOrder, latestEnt] = await Promise.all([
          firestoreGet(c.env, doc(id)).catch(() => null),
          firestoreGet(c.env, entDoc(id)).catch(() => null)
        ]);
        if (latestOrder && assertOwned(latestOrder, c.get('billingCustomer')) && latestOrder.status === 'paid') {
          return c.json({ order: publicOrder(latestOrder), entitlementActive: latestEnt?.state === 'sandbox_paid' });
        }
        throw commitErr;
      }
    } catch (err) { return respondErr(c, err); }
  });

  app.get('/api/billing/orders/:id', customer, async c => {
    const id = c.req.param('id');
    if (!/^[a-f0-9]{40}$/.test(id)) return errorResponse(c, 'BILLING_ORDER_INVALID');
    try {
      const order = await firestoreGet(c.env, doc(id));
      if (!assertOwned(order, c.get('billingCustomer'))) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      if (order.status === 'paid') {
        const entitlement = await firestoreGet(c.env, entDoc(id));
        return c.json({ order: publicOrder(order), entitlementActive: entitlement?.state === 'sandbox_paid' });
      }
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
      return c.json({
        active: order.status === 'paid' && entitlement?.state === 'sandbox_paid',
        sandbox: true,
        entitlement: order.status === 'paid' && entitlement?.state === 'sandbox_paid' ? { orderId, plan: order.plan, state: entitlement.state, issuedAtMs: entitlement.issuedAtMs } : null
      });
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
    let webhookStage = 'prefetch';
    try {
      const eventTxId = eventType.startsWith('adjustment.') ? event?.data?.transaction_id : event?.data?.id;
      if (!isPaddleTx(eventTxId)) return errorResponse(c, 'BILLING_WEBHOOK_INVALID');
      // Use webhook custom_data only as a prefetch hint; always validate against Paddle's authoritative tx.
      const hintOrderId = event?.data?.custom_data?.eboto_order_id;
      const hasHintOrder = /^[a-f0-9]{40}$/.test(String(hintOrderId || ''));
      const [existingEvent, tx, hintedOrderRaw] = await Promise.all([
        firestoreGet(c.env, eventDoc(eventId)),
        paddleSandboxRequest(c.env, `/transactions/${eventTxId}?include=address`, { timeoutMs: 4500 }),
        hasHintOrder ? firestoreGet(c.env, doc(hintOrderId), { raw: true }) : Promise.resolve(null)
      ]);
      if (existingEvent) return c.json({ ok: true, duplicate: true });
      const orderId = tx?.custom_data?.eboto_order_id;
      if (!/^[a-f0-9]{40}$/.test(String(orderId || ''))) return c.json({ ok: true, ignored: true });
      webhookStage = 'order_lookup';
      const orderRaw = hasHintOrder && hintOrderId === orderId && hintedOrderRaw
        ? hintedOrderRaw
        : await firestoreGet(c.env, doc(orderId), { raw: true });
      const order = decode(orderRaw);
      const txMatches = order ? transactionMatchesOrder(tx, order) : false;
      if (!order || !orderRaw || !txMatches || order.transactionId !== tx.id || order.environment !== 'sandbox') {
        console.error('[BILLING_WEBHOOK_ORDER_MISMATCH]', JSON.stringify({
          eventId,
          eventType,
          orderId,
          txId: tx?.id || null,
          orderFound: Boolean(order && orderRaw),
          orderTxIdMatch: order?.transactionId === tx?.id,
          orderEnvMatch: order?.environment === 'sandbox',
          ...(order ? diagnoseTransactionMismatch(tx, order) : {})
        }));
        return errorResponse(c, 'BILLING_WEBHOOK_ORDER_MISMATCH', 409);
      }
      const now = ts();
      const writes = [buildSetWrite(c.env, eventDoc(eventId), { eventId, eventType, orderId, transactionId: tx.id, receivedAtMs: now },
        { merge: false, currentDocument: { exists: false } })];
      let state = order.status;
      let settledTotals = null;
      if (eventType === 'transaction.completed' && !['paid', 'refund_review'].includes(order.status)) {
        webhookStage = 'verify_completed';
        if (tx.status !== 'completed') return errorResponse(c, 'BILLING_WEBHOOK_RETRY', 503);
        const [verified, adjustments] = await Promise.all([
          verifyCompleted(c.env, tx, order, { timeoutMs: 4000 }),
          order.price.version
            ? paddleSandboxRequest(c.env, '/adjustments?transaction_id=' + tx.id, { timeoutMs: 4000 })
            : Promise.resolve([])
        ]);
        if (!verified) return errorResponse(c, 'BILLING_WEBHOOK_ORDER_MISMATCH', 409);
        if (order.price.version && (!Array.isArray(adjustments) || adjustments.length)) {
          return errorResponse(c, 'BILLING_WEBHOOK_RETRY', 503);
        }
        state = 'paid';
        settledTotals = extractSettledTotals(tx);
        writes.push(entitlementWrite(c.env, order, now));
      } else if (eventType === 'adjustment.updated' && ['refund', 'chargeback'].includes(event.data?.action) && event.data?.status === 'approved') {
        // Refunds require operator verification before any real provisioning. Suspend sandbox access immediately.
        state = 'refund_review';
        writes.push(buildSetWrite(c.env, entDoc(orderId), { state: 'refund_review', updatedAtMs: now }, { merge: true }));
      } else if (['transaction.canceled', 'transaction.past_due'].includes(eventType) && ['created', 'checkout_pending', 'checkout_ready', 'payment_failed'].includes(order.status)) {
        state = eventType === 'transaction.canceled' ? 'canceled' : 'payment_failed';
      }
      webhookStage = 'commit';
      if (state !== order.status || writes.length > 1) {
        writes.push(buildSetWrite(c.env, doc(orderId), { status: state, updatedAtMs: now, ...(settledTotals ? { settledTotals } : {}) },
          { currentDocument: { updateTime: orderRaw.updateTime } }));
      }
      await firestoreCommit(c.env, writes);
      return c.json({ ok: true });
    } catch (err) {
      // Firestore preconditions also deduplicate concurrent deliveries. Check before signaling retry.
      if (await firestoreGet(c.env, eventDoc(eventId)).catch(() => null)) return c.json({ ok: true, duplicate: true });
      const errCode = /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '') ? err.message : 'UNCLASSIFIED_ERROR';
      console.error('[BILLING_WEBHOOK_RETRY]', JSON.stringify({
        eventId, eventType, stage: webhookStage,
        errorType: err?.name || 'Error',
        internalCode: errCode,
        upstreamStatus: Number.isInteger(err?.status) ? err.status : null
      }));
      return errorResponse(c, 'BILLING_WEBHOOK_RETRY', 503);
    }
  });
}
