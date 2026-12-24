// E-Boto Billing HTTP Routes (PAY-ENG-FINAL-001)
// Security & Reliability Hardened:
//   - Pre-auth IP rate limit (DO AuthState when available, KV fallback) BEFORE Firebase lookup
//   - Per-account distributed rate limits separated by operation (quote, checkout, orders, status, bind)
//   - Streaming body-size caps (readBodyLimited) before JSON parsing or signature checks
//   - Environment-driven collection namespaces (zero hardcoded billing_sandbox_* or sandbox_paid)
//   - Durable inbox-first webhook ingress: ZERO Paddle API calls before HTTP 200 ACK
//   - Bare generic 401 on webhook auth failure (no reason leaked externally)
//   - Emergency kill switch (BILLING_CHECKOUT_SUSPENDED=true) pauses new orders/checkouts only
//   - Server-authoritative country, 15m quote TTL, opaque custom_data (no UID in Paddle metadata)

import { buildSetWrite, firestoreCommit, firestoreGet, verifyFirebaseIdToken } from '../lib/firebase.js';
import { loadRegionalPrice, PRICING_VERSION } from '../lib/regional-pricing.js';
import { checkRateLimitKV, getClientIp } from '../middleware/auth.js';
import { authState } from '../lib/auth-state.js';
import { billingCol, DEFAULT_MAX_WEBHOOK_BYTES, DEFAULT_QUOTE_TTL_MS, validateEnvironmentTuple } from '../lib/billing-env.js';
import { billingContext, createFirestoreBillingStore } from '../lib/billing-firestore.js';
import { DISPATCH_STATES, dispatchInboxEvent } from '../lib/billing-queue.js';
import { createBillingService, HANDLED_WEBHOOK_EVENTS } from '../lib/billing-service.js';
import { getAccountLicense, listAccountLicenses, toPublicLicenseView } from '../lib/license-fulfillment.js';
import { getAdaptiveCapacityConfig } from '../lib/adaptive-pricing.js';
import { bindEntitlementAtomic, createPricingSnapshotCache, getEntitlementSigningConfig } from '../lib/entitlement-guard.js';
import {
  billingConfig,
  billingPlan,
  errorResponse,
  paddleApiRequest,
  listPaddleAdjustments,
  findPaddleOrder,
  previewTotals,
  productIdFor,
  publicOrder,
  readBodyLimited,
  regionalItem,
  sha256Hex,
  transactionMatchesOrder,
  verifyPaddleSignatureDetailed,
} from '../lib/billing-core.js';
import {
  assertMeetsPaddleMinimum,
  assertValidFxMeta,
  buildDualCurrencyPrice,
  DEFAULT_FALLBACK_PAYMENT_CURRENCY,
  isPaddleSupportedCurrency,
  resolveOrderPayment,
} from '../lib/payment-currency.js';

const MAX_BODY = 8192;
const ts = () => Date.now();
const isId = (s) => /^[a-f0-9-]{36}$/i.test(String(s || ''));
const isPaddleTx = (s) => /^txn_[a-z0-9]{26}$/.test(String(s || ''));
const isOrderId = (s) => /^[a-f0-9]{40}$/.test(String(s || '')) || /^pi_[a-f0-9]{32}$/.test(String(s || ''));

function resolvePrefix(env) {
  const rawMode = String(env?.PADDLE_ENVIRONMENT || 'sandbox').trim().toLowerCase();
  const mode = rawMode === 'production' ? 'live' : rawMode;
  const fallback = mode === 'live' ? 'billing_live' : 'billing_sandbox';
  const configured = String(env?.BILLING_COLLECTION_PREFIX || fallback).trim();
  return /^[a-z][a-z0-9_]{2,40}$/.test(configured) ? configured : fallback;
}

function resolveEnvLabel(env) {
  const rawMode = String(env?.PADDLE_ENVIRONMENT || 'sandbox').trim().toLowerCase();
  return (rawMode === 'live' || rawMode === 'production') ? 'live' : 'sandbox';
}

function resolveEntitlementActiveState(env) {
  return resolveEnvLabel(env) === 'live' ? 'active' : 'sandbox_paid';
}

function createPaddleProviderAdapter(env) {
  return {
    async createTransaction({ currency, amountMinor, productId, planName, customData }) {
      const items = [{
        quantity: 1,
        price: {
          ...(productId ? { product_id: productId } : {}),
          description: `E-Boto ${planName || 'Plan'} (one election)`,
          name: `E-Boto ${planName || 'Plan'}`,
          billing_cycle: null,
          tax_mode: 'external',
          unit_price: {
            amount: String(amountMinor),
            currency_code: currency,
          },
          quantity: { minimum: 1, maximum: 1 },
        },
      }];
      return paddleApiRequest(env, '/transactions', {
        method: 'POST',
        body: {
          collection_mode: 'automatic',
          currency_code: currency,
          items,
          custom_data: customData,
        },
      });
    },
    async getTransaction(txId, { includeAddress = true } = {}) {
      const q = includeAddress ? '?include=address' : '';
      return paddleApiRequest(env, `/transactions/${txId}${q}`, { timeoutMs: 6000 });
    },
    async listAdjustments(txId) {
      return listPaddleAdjustments(env, txId);
    },
    findTransactionByOrderId: orderId => findPaddleOrder(env, orderId),
  };
}

/**
 * Distributed rate limiter preferring the AuthState Durable Object when bound,
 * with graceful fallback to existing KV/isolate limiter.
 */
async function checkBillingLimit(env, bucketKey, maxHits, windowMs) {
  if (env?.AUTH_STATE) {
    try {
      const res = await authState(env, `billing:${bucketKey}`, 'rate', { max: maxHits, windowMs });
      return { limited: Boolean(res?.limited) };
    } catch {
      // Fall through to KV limiter on DO transient failure
    }
  }
  return checkRateLimitKV(env, `billing:${bucketKey}`, maxHits, Math.ceil(windowMs / 1000), { shared: true });
}

function preAuthIpLimit(maxHits = 30, windowMs = 60_000) {
  return async (c, next) => {
    const ip = getClientIp(c) || 'unknown';
    const rl = await checkBillingLimit(c.env, `ip:${ip}`, maxHits, windowMs);
    if (rl.limited) return errorResponse(c, 'BILLING_RATE_LIMIT', 429);
    return next();
  };
}

function accountLimit(scope, maxHits = 12, windowMs = 60_000) {
  return async (c, next) => {
    const user = c.get('billingCustomer');
    const id = user?.uid || getClientIp(c) || 'unknown';
    const rl = await checkBillingLimit(c.env, `${scope}:${id}`, maxHits, windowMs);
    if (rl.limited) return errorResponse(c, 'BILLING_RATE_LIMIT', 429);
    return next();
  };
}

async function jsonLimited(c) {
  const { text } = await readBodyLimited(c.req.raw || c.req, MAX_BODY);
  try { return JSON.parse(text); } catch { throw new Error('BILLING_INVALID_JSON'); }
}

async function customer(c, next) {
  const token = String(c.req.header('authorization') || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return errorResponse(c, 'BILLING_AUTH_REQUIRED', 401);
  try {
    const u = await verifyFirebaseIdToken(c.env, token);
    if (!u?.uid || u.disabled || !u.email || u.emailVerified !== true) {
      return errorResponse(c, 'BILLING_VERIFIED_ACCOUNT_REQUIRED', 403);
    }
    c.set('billingCustomer', {
      uid: u.uid,
      email: u.email,
      institutionId: u.institutionId || null,
      authTime: u.authTime ?? u.auth_time ?? null,
    });
    return next();
  } catch {
    return errorResponse(c, 'BILLING_AUTH_INVALID', 401);
  }
}

function decodeValue(v) {
  if (!v || typeof v !== 'object') throw new Error('BILLING_DOCUMENT_INVALID');
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, decodeValue(x)]));
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  throw new Error('BILLING_DOCUMENT_INVALID');
}
const decode = (raw) => (raw ? Object.fromEntries(Object.entries(raw.fields || {}).map(([k, v]) => [k, decodeValue(v)])) : null);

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
    redirect: 'manual',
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
    quotedAt,
  });
}

export async function quote(env, planId, country, deps = {}) {
  let stage = 'plan_validation';
  const regionalPriceLoader = deps.loadRegionalPrice || loadRegionalPrice;
  const fxLoader = deps.loadFxRate || loadFxRate;
  const paddleRequest = deps.paddleSandboxRequest || paddleApiRequest;
  const nowMs = deps.nowMs ?? Date.now();

  try {
    const plan = billingPlan(planId);
    if (!plan) throw new Error('BILLING_PLAN_INVALID');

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
        preview: null,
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
          address: { country_code: country },
        },
      }
    );

    stage = 'preview_validation';
    return {
      plan,
      price,
      display: price.display,
      payment: price.payment,
      fx: price.fx,
      preview: previewTotals(result, price),
    };
  } catch (err) {
    console.error('[BILLING_QUOTE_FAILURE]', JSON.stringify({
      stage,
      planId,
      country,
      errorType: err?.name || 'Error',
      internalCode: /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '') ? err.message : 'UNCLASSIFIED_ERROR',
      upstreamStatus: Number.isInteger(err?.status) ? err.status : null,
    }));
    throw err;
  }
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
    BILLING_CHECKOUT_SUSPENDED: 503,
    BILLING_PRICE_CONFIG_INVALID: 503,
    BILLING_PRICE_NOT_CONFIGURED: 503,
    BILLING_INVALID_PRICE: 503,
    PADDLE_UNEXPECTED_REDIRECT: 502,
    PADDLE_UPSTREAM_UNAVAILABLE: 502,
    PADDLE_REQUEST_REJECTED: 502,
  };
  return errorResponse(c, map[code] ? code : 'BILLING_UNAVAILABLE', map[code] || 503);
}


// COST-PAY-011: Isolate-scoped shared immutable pricing snapshot cache + in-flight request coalescing.
// Never caches personalized quoteId, uid, or expiresAt.
export const pricingSnapshotCache = createPricingSnapshotCache({ ttlMs: 5 * 60 * 1000, maxEntries: 128 });
const inflightPricingSnapshots = new Map();

export function registerBillingRoutes(app, { cachePricing = true } = {}) {
  app.use?.('/api/billing/*', async (c, next) => {
    const env = c.env;
    c.env = billingContext(env);
    try { await next(); } finally { c.env = env; }
  });
  const docPath = (env, id) => billingCol(resolvePrefix(env), `orders/${id}`);
  const entPath = (env, id) => billingCol(resolvePrefix(env), `entitlements/${id}`);
  const quotePath = (env, id) => billingCol(resolvePrefix(env), `quotes/${id}`);
  const inboxPath = (env, id) => billingCol(resolvePrefix(env), `webhook_inbox/${id}`);
  const statusView = (order, ent, activeState) => {
    const view = publicOrder(order);
    const owned = ent && ent.uid === order.uid && ent.orderId === order.id &&
      ent.environment === order.environment && ent.institutionId === order.institutionId;
    if (owned) {
      view.A_o = ent.A_o;
      view.B_o = ent.B_o;
    }
    const active = Boolean(owned && order.status === 'paid' && ent.state === activeState &&
      ['AVAILABLE', 'BOUND'].includes(ent.A_o));
    const license = owned ? toPublicLicenseView({ order, entitlement: ent, envLabel: order.environment || 'sandbox' }) : null;
    return { order: view, entitlementActive: active, ...(license ? { license } : {}) };
  };
  const isOwned = (order, user, env) => Boolean(order && order.uid === user.uid && (!order.institutionId || order.institutionId === (user.institutionId || user.uid)) && (order.environment || 'sandbox') === resolveEnvLabel(env));

  app.get('/api/billing/config', preAuthIpLimit(30), customer, (c) => {
    try {
      const cfg = billingConfig(c.env);
      const token = cfg.clientToken || '';
      const expectedPrefix = cfg.environment === 'live' ? 'live_' : 'test_';
      if (!token.startsWith(expectedPrefix)) {
        return errorResponse(c, 'BILLING_CLIENT_TOKEN_NOT_CONFIGURED', 503);
      }
      return c.json({
        environment: cfg.environment,
        clientToken: token,
        checkoutSuspended: String(c.env.BILLING_CHECKOUT_SUSPENDED || '').toLowerCase() === 'true',
      });
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.get('/api/billing/quote', preAuthIpLimit(30), customer, accountLimit('quote', 15), async (c) => {
    if (String(c.env.BILLING_CHECKOUT_SUSPENDED || '').toLowerCase() === 'true') {
      return errorResponse(c, 'BILLING_CHECKOUT_SUSPENDED', 503);
    }
    try {
      const input = c.req.query('planId');
      const id = /^[0-4]$/.test(input || '') ? Number(input) : NaN;
      if (!Number.isInteger(id)) return errorResponse(c, 'BILLING_PLAN_INVALID');
      const origin = (() => { try { return new URL(c.req.url).origin; } catch { return null; } })();
      const cfHeader = String(c.req.header('cf-ipcountry') || '').trim().toUpperCase();
      const edgeCountry = /^[A-Z]{2}$/.test(cfHeader) && !['XX', 'T1'].includes(cfHeader) ? cfHeader : null;
      const isLive = resolveEnvLabel(c.env) === 'live';
      const requestedCountry = String(c.req.query('country') || '').trim().toUpperCase();
      // Server-authoritative country in live; explicit sandbox override only when not live.
      const effectiveCountry = isLive
        ? (edgeCountry || 'PH')
        : (/^[A-Z]{2}$/.test(requestedCountry) ? requestedCountry : (edgeCountry || 'PH'));

      const envLabel = resolveEnvLabel(c.env);
      // Validate even warm requests. Scope snapshots to the actual commercial inputs.
      if (id) billingConfig(c.env);
      const cacheKey = await sha256Hex(JSON.stringify([id, effectiveCountry, origin,
        PRICING_VERSION, c.env.BILLING_POLICY_VERSION, c.env.FIREBASE_PROJECT_ID,
        c.env.BILLING_FX_URL, c.env.BILLING_PPP_URL, c.env.PADDLE_FALLBACK_PAYMENT_CURRENCY,
        id ? productIdFor(c.env, billingPlan(id)) : null]));
      let result = cachePricing ? pricingSnapshotCache.get(envLabel, cacheKey) : await quote(c.env, id, effectiveCountry, { origin });
      if (!result) {
        const coalesceKey = `${envLabel}:${cacheKey}`;
        let pending = inflightPricingSnapshots.get(coalesceKey);
        if (!pending) {
          pending = Promise.resolve().then(() => quote(c.env, id, effectiveCountry, { origin }))
            .then((snap) => {
              pricingSnapshotCache.set(envLabel, cacheKey, snap);
              return snap;
            })
            .finally(() => inflightPricingSnapshots.delete(coalesceKey));
          inflightPricingSnapshots.set(coalesceKey, pending);
        }
        result = await pending;
      }
      const quoteId = crypto.randomUUID().replaceAll('-', '');
      const expiresAt = new Date(ts() + DEFAULT_QUOTE_TTL_MS).toISOString();
      const record = {
        ...result,
        uid: c.get('billingCustomer').uid,
        expiresAt,
        environment: resolveEnvLabel(c.env),
        consumed: false,
      };
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, quotePath(c.env, quoteId), record, { merge: false, currentDocument: { exists: false } }),
      ]);
      return c.json({ ...result, quoteId, expiresAt, edgeCountry, country: effectiveCountry, environment: resolveEnvLabel(c.env) });
    } catch (err) {
      return respondErr(c, err);
    }
  });

  // Cross-device order & entitlement discovery (indexed query on uid)
  app.get('/api/billing/orders', preAuthIpLimit(30), customer, accountLimit('list_orders', 20), async (c) => {
    try {
      const store = createFirestoreBillingStore(c.env);
      const service = createBillingService({
        store,
        provider: createPaddleProviderAdapter(c.env),
        env: c.env,
      });
      const res = await service.listUserOrders({
        authUser: c.get('billingCustomer'),
        limit: Number(c.req.query('limit') || 25),
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/orders', preAuthIpLimit(20), customer, accountLimit('create_order', 12), async (c) => {
    if (String(c.env.BILLING_CHECKOUT_SUSPENDED || '').toLowerCase() === 'true') {
      return errorResponse(c, 'BILLING_CHECKOUT_SUSPENDED', 503);
    }
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const planId = body?.planId;
    const organizationName = String(body?.organizationName || '').trim();
    const idempotencyKey = String(body?.idempotencyKey || '');
    if (
      !billingPlan(planId)
      || organizationName.length < 3
      || organizationName.length > 140
      || !/^[\p{L}\p{M}\p{N} _.'&()\-/]+$/u.test(organizationName)
      || !isId(idempotencyKey)
    ) {
      return errorResponse(c, 'BILLING_ORDER_INVALID');
    }
    const user = c.get('billingCustomer');
    const id = (await sha256Hex(`${user.uid}:${idempotencyKey}`)).slice(0, 40);
    const path = docPath(c.env, id);
    const envLabel = resolveEnvLabel(c.env);
    try {
      const existing = await firestoreGet(c.env, path);
      if (existing) {
        if (!isOwned(existing, user, c.env) || existing.plan.id !== planId || existing.organizationName !== organizationName || existing.quoteId !== body.quoteId) {
          return errorResponse(c, 'BILLING_IDEMPOTENCY_CONFLICT', 409);
        }
        return c.json({ order: publicOrder(existing) });
      }
      const quoteId = body?.quoteId;
      if (!/^[a-f0-9]{32}$/.test(quoteId || '')) throw new Error('BILLING_QUOTE_EXPIRED');
      const snapshot = await firestoreGet(c.env, quotePath(c.env, quoteId), { raw: true });
      const q = decode(snapshot);
      if (
        !snapshot || !q
        || q.uid !== user.uid
        || q.environment !== envLabel
        || q.plan.id !== planId
        || q.consumed
        || (planId !== 0 && q.price?.version !== PRICING_VERSION)
        || !(Date.parse(q.expiresAt) > ts())
      ) {
        throw new Error('BILLING_QUOTE_EXPIRED');
      }
      const { plan, price, preview, expiresAt } = q;
      const now = ts();
      const order = {
        id,
        orderId: id,
        quoteId,
        preview,
        expiresAt,
        uid: user.uid,
        institutionId: user.institutionId || user.uid,
        plan,
        price,
        display: q.display || price?.display || null,
        payment: q.payment || price?.payment || null,
        fx: q.fx || price?.fx || null,
        organizationName,
        tier: plan.id,
        maxRegisteredVoters: plan.maxVoters,
        countryCode: price.country,
        productId: price.productId || null,
        paymentAmountMinor: (q.payment || price.payment)?.amountMinor,
        paymentCurrency: (q.payment || price.payment)?.currency,
        environment: envLabel,
        status: plan.id === 0 ? 'free_pending_review' : 'created',
        P_o: 'UNPAID',
        A_o: 'NOT_ISSUED',
        B_o: 'UNBOUND',
        R_o: 'NONE',
        createdAtMs: now,
        updatedAtMs: now,
      };
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, path, order, { merge: false, currentDocument: { exists: false } }),
        buildSetWrite(c.env, quotePath(c.env, quoteId), { consumed: true }, { currentDocument: { updateTime: snapshot.updateTime } }),
      ]);
      return c.json({ order: publicOrder(order) }, 201);
    } catch (err) {
      const existing = await firestoreGet(c.env, path).catch(() => null);
      if (existing && isOwned(existing, user, c.env) && existing.plan.id === planId && existing.organizationName === organizationName && existing.quoteId === body.quoteId) {
        return c.json({ order: publicOrder(existing) });
      }
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/checkout', preAuthIpLimit(20), customer, accountLimit('checkout', 10), async (c) => {
    if (String(c.env.BILLING_CHECKOUT_SUSPENDED || '').toLowerCase() === 'true') {
      return errorResponse(c, 'BILLING_CHECKOUT_SUSPENDED', 503);
    }
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const id = body?.orderId;
    if (!isOrderId(id)) return errorResponse(c, 'BILLING_ORDER_INVALID');
    const user = c.get('billingCustomer');
    const envLabel = resolveEnvLabel(c.env);
    try {
      const raw = await firestoreGet(c.env, docPath(c.env, id), { raw: true });
      const order = decode(raw);
      if (!raw || !isOwned(order, user, c.env)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      if (order.plan.id === 0) return errorResponse(c, 'BILLING_FREE_PLAN_NO_CHECKOUT', 409);
      if (order.status === 'paid' || order.P_o === 'PAID') return errorResponse(c, 'BILLING_ALREADY_PAID', 409);
      if (['created', 'checkout_ready'].includes(order.status) && order.price?.version !== PRICING_VERSION) {
        return errorResponse(c, 'BILLING_QUOTE_EXPIRED', 409);
      }
      if (order.transactionId && order.status === 'checkout_ready') {
        // Verify transaction eligibility before reusing
        const liveTx = await paddleApiRequest(c.env, `/transactions/${order.transactionId}`, { timeoutMs: 5000 });
        if (!transactionMatchesOrder(liveTx, order, { requireBoundTxId: true })) throw new Error('BILLING_ORDER_MISMATCH');
        if (liveTx && ['completed', 'paid'].includes(String(liveTx.status).toLowerCase())) {
          return errorResponse(c, 'BILLING_ALREADY_PAID', 409);
        }
        if (liveTx && String(liveTx.status).toLowerCase() === 'canceled') {
          return errorResponse(c, 'BILLING_ORDER_NOT_PAYABLE', 409);
        }
        return c.json({ order: publicOrder(order), transactionId: order.transactionId, checkoutUrl: order.checkoutUrl || null });
      }
      if (order.status === 'checkout_pending' || order.R_o === 'CHECKOUT_RECONCILIATION_REQUIRED') {
        return errorResponse(c, 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED', 409);
      }
      if (order.status !== 'created') return errorResponse(c, 'BILLING_ORDER_NOT_PAYABLE', 409);
      if (!order.price?.version || !(Date.parse(order.expiresAt) > ts())) {
        await firestoreCommit(c.env, [
          buildSetWrite(c.env, docPath(c.env, id), { status: 'expired', updatedAtMs: ts() }, { currentDocument: { updateTime: raw.updateTime } }),
        ]);
        return errorResponse(c, 'BILLING_QUOTE_EXPIRED', 409);
      }
      const payment = resolveOrderPayment(order);
      if (!isPaddleSupportedCurrency(payment.currency)) {
        return errorResponse(c, 'BILLING_UNSUPPORTED_PAYMENT_CURRENCY', 503);
      }
      const minCheck = assertMeetsPaddleMinimum(payment.amountMinor, payment.currency);
      if (!minCheck.ok) {
        return errorResponse(c, 'BILLING_INVALID_PRICE', 503);
      }
      const now = ts();
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, docPath(c.env, id), { status: 'checkout_pending', R_o: 'CHECKOUT_RECONCILIATION_REQUIRED', checkoutPendingSinceMs: now, updatedAtMs: now },
          { currentDocument: { updateTime: raw.updateTime } }),
      ]);
      // Data minimization: send ONLY opaque orderId + environment in Paddle custom_data
      let tx;
      try {
        tx = await paddleApiRequest(c.env, '/transactions', {
          method: 'POST',
          body: {
            collection_mode: 'automatic',
            currency_code: payment.currency,
            items: [regionalItem(order.plan, order.price)],
            custom_data: { orderId: id, environment: envLabel },
          },
        });
      } catch (createErr) {
        // Release immediately on definite 4xx rejection; otherwise lock for reconciliation
        if (createErr?.isDefiniteRejection) {
          const locked = await firestoreGet(c.env, docPath(c.env, id), { raw: true }).catch(() => null);
          if (decode(locked)?.status === 'checkout_pending' && !decode(locked).transactionId) {
            await firestoreCommit(c.env, [
              buildSetWrite(c.env, docPath(c.env, id), { status: 'created', R_o: 'NONE', checkoutPendingSinceMs: null, updatedAtMs: ts() },
                { currentDocument: { updateTime: locked.updateTime } }),
            ]).catch(() => {});
          }
        }
        throw createErr;
      }
      if (!transactionMatchesOrder(tx, order)) throw new Error('PADDLE_TRANSACTION_MISMATCH');
      const locked = await firestoreGet(c.env, docPath(c.env, id), { raw: true });
      if (decode(locked)?.status !== 'checkout_pending') throw new Error('BILLING_ORDER_MISMATCH');
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, docPath(c.env, id),
          { transactionId: tx.id, paddleTransactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', R_o: 'NONE', updatedAtMs: ts() },
          { currentDocument: { updateTime: locked.updateTime } }),
      ]);
      const updated = { ...order, transactionId: tx.id, checkoutUrl: tx.checkout?.url || null, status: 'checkout_ready', R_o: 'NONE', updatedAtMs: ts() };
      return c.json({ order: publicOrder(updated), transactionId: tx.id, checkoutUrl: tx.checkout?.url || null });
    } catch (err) {
      if (['FAILED_PRECONDITION','ABORTED','ALREADY_EXISTS'].includes(err?.status)) {
        return errorResponse(c, 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED', 409);
      }
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/reconcile', preAuthIpLimit(20), customer, accountLimit('reconcile', 15), async (c) => {
    try {
      const body = await jsonLimited(c);
      const id = body?.orderId;
      if (!isOrderId(id)) return errorResponse(c, 'BILLING_ORDER_INVALID');
      const raw = await firestoreGet(c.env, docPath(c.env, id), { raw: true });
      const order = decode(raw);
      const user = c.get('billingCustomer');
      if (!raw || !isOwned(order, user, c.env)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      const activeState = resolveEntitlementActiveState(c.env);
      if (order.status === 'paid') {
        const entitlement = await firestoreGet(c.env, entPath(c.env, id));
        return c.json(statusView(order, entitlement, activeState));
      }
      if (!order.price?.version || !isPaddleTx(order.transactionId) || !['checkout_ready', 'checkout_pending', 'payment_failed'].includes(order.status)) {
        return c.json({ order: publicOrder(order) });
      }
      const tx = await paddleApiRequest(c.env, `/transactions/${order.transactionId}?include=address`, { timeoutMs: 6000 });
      if (tx?.status !== 'completed') return c.json({ order: publicOrder(order) });
      const provider = createPaddleProviderAdapter(c.env);
      const adjustments = await provider.listAdjustments(order.transactionId);
      const store = createFirestoreBillingStore(c.env);
      const service = createBillingService({ store, provider, env: c.env });
      await service.reconcileOrder(id, order.transactionId, tx, adjustments);
      const latest = await store.get(billingCol(resolvePrefix(c.env), 'orders'), id);
      if (!isOwned(latest, user, c.env)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      const entitlement = await firestoreGet(c.env, entPath(c.env, id));
      return c.json(statusView(latest, entitlement, activeState));
    } catch (err) {
      return respondErr(c, err);
    }
  });

  // PAY-FUL-001: Authorized Institutional Election Licenses endpoints (strict owner + env isolation)
  app.get('/api/billing/licenses', preAuthIpLimit(30), customer, accountLimit('list_licenses', 30), async (c) => {
    try {
      const store = createFirestoreBillingStore(c.env);
      const res = await listAccountLicenses({
        store,
        collectionPrefix: resolvePrefix(c.env),
        authUser: c.get('billingCustomer'),
        envLabel: resolveEnvLabel(c.env),
        limit: Number(c.req.query('limit') || 25),
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  // ACL-001: Adaptive Capacity Licensing endpoints (strict server-authoritative pricing & ownership)
  app.get('/api/billing/capacity/config', preAuthIpLimit(30), customer, (c) => {
    return c.json({
      sandbox: resolveEnvLabel(c.env) === 'sandbox',
      environment: resolveEnvLabel(c.env),
      ...getAdaptiveCapacityConfig(),
    });
  });

  app.get('/api/billing/capacity/quote', preAuthIpLimit(30), customer, accountLimit('capacity_quote', 20), async (c) => {
    const capacity = Number(c.req.query('capacity'));
    const edgeCountry = c.req.header('cf-ipcountry') || 'PH';
    const requestedCountry = c.req.query('country') || null;
    try {
      const origin = (() => { try { return new URL(c.req.url).origin; } catch { return null; } })();
      const store = createFirestoreBillingStore(c.env);
      const svc = createBillingService({ env: c.env, store, snapshotOrigin: origin });
      const res = await svc.quoteAdaptiveCapacity({ capacity, edgeCountry, requestedCountry });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/licenses/:id/extensions/quote', preAuthIpLimit(20), customer, accountLimit('ext_quote', 20), async (c) => {
    const id = c.req.param('id');
    if (!isOrderId(id)) return errorResponse(c, 'LICENSE_NOT_FOUND', 404);
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const additionalCapacity = Number(body?.additionalCapacity);
    const edgeCountry = c.req.header('cf-ipcountry') || 'PH';
    const requestedCountry = body?.country || null;
    try {
      const origin = (() => { try { return new URL(c.req.url).origin; } catch { return null; } })();
      const store = createFirestoreBillingStore(c.env);
      const svc = createBillingService({ env: c.env, store, snapshotOrigin: origin });
      const res = await svc.quoteLicenseExtension({
        authUser: c.get('billingCustomer'),
        licenseId: id,
        additionalCapacity,
        edgeCountry,
        requestedCountry,
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/licenses/:id/extensions', preAuthIpLimit(20), customer, accountLimit('ext_create', 10), async (c) => {
    const id = c.req.param('id');
    if (!isOrderId(id)) return errorResponse(c, 'LICENSE_NOT_FOUND', 404);
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const additionalCapacity = Number(body?.additionalCapacity);
    const clientNonce = String(body?.clientNonce || body?.idempotencyKey || 'default').trim().slice(0, 80);
    const edgeCountry = c.req.header('cf-ipcountry') || 'PH';
    const requestedCountry = body?.country || null;
    try {
      const origin = (() => { try { return new URL(c.req.url).origin; } catch { return null; } })();
      const store = createFirestoreBillingStore(c.env);
      const svc = createBillingService({ env: c.env, store, snapshotOrigin: origin });
      const res = await svc.createCapacityExtensionIntent({
        authUser: c.get('billingCustomer'),
        licenseId: id,
        additionalCapacity,
        edgeCountry,
        requestedCountry,
        clientNonce,
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.get('/api/billing/licenses/:id/extensions', preAuthIpLimit(30), customer, accountLimit('ext_history', 30), async (c) => {
    const id = c.req.param('id');
    if (!isOrderId(id)) return errorResponse(c, 'LICENSE_NOT_FOUND', 404);
    try {
      const store = createFirestoreBillingStore(c.env);
      const svc = createBillingService({ env: c.env, store });
      const res = await svc.getLicenseCapacityHistory({
        authUser: c.get('billingCustomer'),
        licenseId: id,
        limit: Number(c.req.query('limit') || 50),
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.get('/api/billing/licenses/:id', preAuthIpLimit(30), customer, accountLimit('get_license', 30), async (c) => {
    const id = c.req.param('id');
    if (!isOrderId(id)) return errorResponse(c, 'LICENSE_NOT_FOUND', 404);
    try {
      const store = createFirestoreBillingStore(c.env);
      const res = await getAccountLicense({
        store,
        collectionPrefix: resolvePrefix(c.env),
        authUser: c.get('billingCustomer'),
        envLabel: resolveEnvLabel(c.env),
        licenseId: id,
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.get('/api/billing/orders/:id', preAuthIpLimit(30), customer, accountLimit('status', 30), async (c) => {
    const id = c.req.param('id');
    if (!isOrderId(id)) return errorResponse(c, 'BILLING_ORDER_INVALID');
    try {
      const order = await firestoreGet(c.env, docPath(c.env, id));
      if (!isOwned(order, c.get('billingCustomer'), c.env)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      const activeState = resolveEntitlementActiveState(c.env);
      if (order.status === 'paid') {
        const entitlement = await firestoreGet(c.env, entPath(c.env, id));
        return c.json(statusView(order, entitlement, activeState));
      }
      return c.json({ order: publicOrder(order) });
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.get('/api/billing/entitlements', preAuthIpLimit(30), customer, accountLimit('status', 30), async (c) => {
    const orderId = c.req.query('orderId');
    if (!isOrderId(orderId)) return errorResponse(c, 'BILLING_ORDER_INVALID');
    try {
      const order = await firestoreGet(c.env, docPath(c.env, orderId));
      if (!isOwned(order, c.get('billingCustomer'), c.env)) return errorResponse(c, 'BILLING_ORDER_NOT_FOUND', 404);
      const entitlement = await firestoreGet(c.env, entPath(c.env, orderId));
      const activeState = resolveEntitlementActiveState(c.env);
      const active = statusView(order, entitlement, activeState).entitlementActive;
      const license = entitlement && entitlement.uid === order.uid && entitlement.orderId === order.id &&
        (entitlement.environment || 'sandbox') === resolveEnvLabel(c.env)
        ? toPublicLicenseView({ order, entitlement, envLabel: resolveEnvLabel(c.env) })
        : null;
      return c.json({
        active,
        sandbox: resolveEnvLabel(c.env) === 'sandbox',
        entitlement: active ? {
          orderId,
          plan: order.plan,
          state: entitlement.state,
          A_o: entitlement.A_o || 'AVAILABLE',
          B_o: entitlement.B_o || 'UNBOUND',
          boundElectionId: entitlement.boundElectionId || null,
          maxRegisteredVoters: entitlement.maxRegisteredVoters,
          issuedAtMs: entitlement.issuedAtMs,
          ...(license ? { licenseReference: license.licenseReference } : {}),
        } : null,
        ...(license ? { license } : {}),
      });
    } catch (err) {
      return respondErr(c, err);
    }
  });

  app.post('/api/billing/entitlements/bind', preAuthIpLimit(20), customer, accountLimit('bind', 10), async (c) => {
    let body;
    try { body = await jsonLimited(c); } catch (err) { return respondErr(c, err); }
    const entitlementId = String(body?.entitlementId || body?.orderId || '').trim();
    const electionId = String(body?.electionId || '').trim();
    if (!isOrderId(entitlementId) || !/^[A-Za-z0-9_-]{3,80}$/.test(electionId)) {
      return errorResponse(c, 'BILLING_BIND_INVALID', 400);
    }
    try {
      const store = createFirestoreBillingStore(c.env);
      const res = await bindEntitlementAtomic({
        store,
        collectionPrefix: resolvePrefix(c.env),
        authUser: c.get('billingCustomer'),
        entitlementId,
        electionId,
        ...(() => {
          const sigCfg = getEntitlementSigningConfig(c.env);
          return {
            signingSecret: sigCfg.signingSecret,
            keyMap: sigCfg.keyMap,
            requireSigningConfig: String(c.env.BILLING_ENFORCEMENT_MODE || 'audit').toLowerCase() === 'enforce',
          };
        })(),
      });
      return c.json(res.body, res.status);
    } catch (err) {
      return respondErr(c, err);
    }
  });

  /**
   * Durable Inbox-First Paddle Webhook Ingress.
   * ZERO external Paddle API calls before HTTP 200 ACK.
   * Enforces streaming UTF-8 byte cap, multi-h1 signature verification,
   * and returns bare generic 401 on any auth failure.
   */
  app.post('/api/billing/webhooks/paddle', async (c) => {
    let envCfg;
    try {
      envCfg = validateEnvironmentTuple(c.env);
      if (!envCfg.ok) return errorResponse(c, 'BILLING_NOT_CONFIGURED', 503);
    } catch {
      return errorResponse(c, 'BILLING_NOT_CONFIGURED', 503);
    }

    let raw;
    try {
      const limited = await readBodyLimited(c.req.raw || c.req, DEFAULT_MAX_WEBHOOK_BYTES);
      raw = limited.text;
    } catch {
      return errorResponse(c, 'BILLING_BODY_TOO_LARGE', 413);
    }

    const sig = await verifyPaddleSignatureDetailed({
      rawBody: raw,
      signatureHeader: c.req.header('paddle-signature'),
      webhookSecret: envCfg.webhookSecret,
      toleranceSec: envCfg.webhookToleranceSec,
    });
    if (!sig.ok) {
      console.warn(JSON.stringify({ event: 'billing_webhook_rejected', reason: sig.reason }));
      return c.json({ error: 'unauthorized' }, 401);
    }

    let event;
    try { event = JSON.parse(raw); } catch { return errorResponse(c, 'BILLING_INVALID_JSON', 400); }
    const eventId = String(event?.event_id || '').trim();
    const eventType = String(event?.event_type || '').trim();
    if (!/^evt_[a-z0-9]{26}$/.test(eventId) || !eventType) {
      return errorResponse(c, 'BILLING_WEBHOOK_INVALID', 400);
    }

    const nowMs = ts();
    const payloadHash = await sha256Hex(raw);
    const handled = HANDLED_WEBHOOK_EVENTS.has(eventType);

    try {
      // Persist durably BEFORE returning HTTP 200; duplicate deliveries are idempotently ACK'd.
      await firestoreCommit(c.env, [
        buildSetWrite(c.env, inboxPath(c.env, eventId), {
          eventId,
          eventType,
          occurredAt: String(event.occurred_at || new Date(nowMs).toISOString()),
          receivedAtMs: nowMs,
          payloadHash,
          rawPayload: handled ? raw : null,
          rawPayloadExpiresAtMs: nowMs + envCfg.rawPayloadRetentionMs,
          status: handled ? 'PENDING' : 'IGNORED',
          dispatchStatus: handled ? DISPATCH_STATES.PENDING_DISPATCH : DISPATCH_STATES.NOT_REQUIRED,
          dispatchAttempts: 0,
          dispatchedAtMs: null,
          lastDispatchError: null,
          attempts: 0,
          nextRetryAtMs: nowMs,
          leaseId: null,
          fencingToken: 0,
          leaseUntilMs: null,
          lastError: null,
        }, { merge: false, currentDocument: { exists: false } }),
      ]);

      if (handled && c.env.BILLING_QUEUE?.send) {
        const dispatchStore = createFirestoreBillingStore(c.env);
        await dispatchInboxEvent({
          store: dispatchStore,
          queue: c.env.BILLING_QUEUE,
          collectionPrefix: envCfg.collectionPrefix,
          eventId,
          eventType,
          environment: envCfg.environment,
          nowMs,
        });
      }
      return c.json({ ok: true, received: true, eventId, duplicate: false });
    } catch (err) {
      const existing = await firestoreGet(c.env, inboxPath(c.env, eventId)).catch(() => null);
      if (existing) return c.json({ ok: true, received: true, eventId, duplicate: true });
      console.error(JSON.stringify({ event: 'billing_webhook_persist_failed', eventId, eventType }));
      return errorResponse(c, 'BILLING_WEBHOOK_RETRY', 503);
    }
  });
}
