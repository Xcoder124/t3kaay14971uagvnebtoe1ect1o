// E-Boto Billing Core Module (PAY-ENG-FINAL-001)
// Zero node:crypto dependency — pure Web Crypto API (Cloudflare Workers native).
// Enforces:
//   - UTF-8 byte-length validation & streaming body-size caps
//   - Multi-h1 Paddle-Signature verification with constant-time comparison
//   - Strict environment tuple validation (sandbox vs live)
//   - Canonical transaction verification (ID, product, price, currency, qty, origin, allowed discounts)
//   - Immutable multi-currency ledger entry builder & per-currency reconciliation
//   - Deep PII redaction & allowlisted public DTOs

import { PRICING_VERSION } from './regional-pricing.js';
import {
  DEFAULT_MAX_WEBHOOK_BYTES,
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  validateEnvironmentTuple,
} from './billing-env.js';
import {
  assertMeetsPaddleMinimum,
  computeDisplayPreviewTotals,
  getMinorUnitExponent,
  isPaddleSupportedCurrency,
  normalizeCurrency,
  resolveOrderDisplay,
  resolveOrderPayment,
} from './payment-currency.js';

export { validateEnvironmentTuple };
export { DEFAULT_MAX_WEBHOOK_BYTES, DEFAULT_WEBHOOK_TOLERANCE_SEC };

const PLANS = Object.freeze([
  { id: 0, code: 'free', name: 'Free', maxVoters: 50, maxRegisteredVoters: 50 },
  { id: 1, code: 'essential', name: 'Essential', maxVoters: 1000, maxRegisteredVoters: 1000 },
  { id: 2, code: 'standard', name: 'Standard', maxVoters: 3500, maxRegisteredVoters: 3500 },
  { id: 3, code: 'professional', name: 'Professional', maxVoters: 7000, maxRegisteredVoters: 7000 },
  { id: 4, code: 'institutional', name: 'Institutional', maxVoters: 15000, maxRegisteredVoters: 15000 },
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function billingPlan(input) {
  if (!Number.isInteger(input)) return null;
  return PLANS[input] || null;
}

export function billingConfig(env) {
  const rawMode = String(env?.PADDLE_ENVIRONMENT || 'sandbox').trim().toLowerCase();
  const isLiveReq = rawMode === 'live' || rawMode === 'production';
  if (isLiveReq && String(env?.BILLING_LIVE_ENABLED || '').toLowerCase() !== 'true') {
    throw new Error('BILLING_SANDBOX_ONLY');
  }
  const tuple = validateEnvironmentTuple(env);
  if (!tuple.ok) {
    if (tuple.errors.includes('MISSING_API_KEY') || tuple.errors.includes('MISSING_WEBHOOK_SECRET')) {
      throw new Error('BILLING_NOT_CONFIGURED');
    }
    throw new Error(`BILLING_ENV_INVALID:${tuple.errors.join(',')}`);
  }
  const rawPriceIds = tuple.isSandbox
    ? (env.PADDLE_SANDBOX_PRICE_IDS || '{}')
    : (env.PADDLE_LIVE_PRICE_IDS || '{}');
  let ids;
  try { ids = JSON.parse(rawPriceIds); } catch { throw new Error('BILLING_PRICE_CONFIG_INVALID'); }
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) throw new Error('BILLING_PRICE_CONFIG_INVALID');
  return {
    ids,
    baseUrl: tuple.apiBaseUrl,
    environment: tuple.environment,
    collectionPrefix: tuple.collectionPrefix,
    apiKey: tuple.apiKey,
    webhookSecret: tuple.webhookSecret,
    clientToken: tuple.clientToken,
    allowedDiscountIds: tuple.allowedDiscountIds,
  };
}

export function priceIdFor(config, plan) {
  const id = config.ids[plan.code] || config.ids[String(plan.id)];
  if (!/^pri_[a-z0-9]{26}$/.test(String(id || ''))) throw new Error('BILLING_PRICE_NOT_CONFIGURED');
  return id;
}

export function productIdFor(env, plan) {
  const tuple = validateEnvironmentTuple(env);
  const raw = tuple.environment === 'live'
    ? (env.PADDLE_LIVE_PRODUCT_IDS || env.PADDLE_PRODUCT_IDS || '{}')
    : (env.PADDLE_SANDBOX_PRODUCT_IDS || env.PADDLE_PRODUCT_IDS || '{}');
  let ids;
  try { ids = JSON.parse(raw); } catch { throw new Error('BILLING_PRODUCT_CONFIG_INVALID'); }
  const id = ids?.[plan.code];
  if (!/^pro_[a-z0-9]{26}$/.test(id || '')) throw new Error('BILLING_PRODUCT_CONFIG_INVALID');
  return id;
}

export function validatePaddlePrice(price, expectedId) {
  if (!price || price.id !== expectedId || price.status !== 'active' || price.billing_cycle !== null || !price.unit_price) {
    throw new Error('BILLING_INVALID_PRICE');
  }
  const { amount, currency_code: currency } = price.unit_price;
  if (!/^\d+$/.test(String(amount)) || !/^[A-Z]{3}$/.test(String(currency)) || BigInt(amount) <= 0n || BigInt(amount) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('BILLING_INVALID_PRICE');
  }
  return { priceId: expectedId, amountMinor: Number(amount), currency };
}

/**
 * Computes UTF-8 byte length accurately (prevents multi-byte bypass).
 */
export function getUtf8ByteLength(text) {
  return textEncoder.encode(String(text ?? '')).byteLength;
}

/**
 * Streaming request-body reader enforcing a strict UTF-8 byte cap before buffering the whole body.
 */
export async function readBodyLimited(request, maxBytes = DEFAULT_MAX_WEBHOOK_BYTES) {
  const contentLengthHeader = request?.headers?.get?.('content-length');
  if (contentLengthHeader && Number(contentLengthHeader) > maxBytes) {
    throw new Error('BILLING_BODY_TOO_LARGE');
  }
  const body = request?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('BILLING_BODY_TOO_LARGE');
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes: merged, text: textDecoder.decode(merged), byteLength: total };
  }
  // Fallback for mocked Hono request objects without ReadableStream
  const text = typeof request === 'string' ? request : await request.text();
  const bytes = textEncoder.encode(text);
  if (bytes.byteLength > maxBytes) {
    throw new Error('BILLING_BODY_TOO_LARGE');
  }
  return { bytes, text, byteLength: bytes.byteLength };
}

/**
 * Deep PII & credential redactor for safe structured logging (handles nested errors & objects).
 */
const REDACT_KEYS = new Set([
  'email', 'customeremail', 'authorization', 'apikey', 'paddle_api_key',
  'webhooksecret', 'paddlesignature', 'password', 'token', 'idtoken',
  'privatekey', 'secret', 'address', 'billingaddress', 'custom_data',
  'card', 'payment_method', 'ip', 'useragent', 'rawpayload',
]);

export function redactPiiDeep(input, depth = 0, seen = new WeakSet()) {
  if (depth > 5) return '[MAX_DEPTH]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    return input
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
      .replace(/pdl_(?:sdbx|live)_apikey_[A-Za-z0-9_-]+/g, '[REDACTED_KEY]')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .slice(0, 500);
  }
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (typeof input !== 'object') return String(input).slice(0, 120);
  if (seen.has(input)) return '[CIRCULAR]';
  seen.add(input);
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => redactPiiDeep(item, depth + 1, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (REDACT_KEYS.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactPiiDeep(v, depth + 1, seen);
    }
  }
  return out;
}

export function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : textEncoder.encode(String(input));
  return crypto.subtle.digest('SHA-256', bytes).then((buf) =>
    Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
  );
}

export function parsePaddleSignatureHeader(headerValue) {
  const raw = String(headerValue || '').trim();
  if (!raw) return { ts: '', h1List: [] };
  let ts = '';
  const h1List = [];
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim();
    if (k === 'ts' && !ts) ts = v;
    if (k === 'h1' && v) h1List.push(v);
  }
  return { ts, h1List };
}

function constantTimeHexEqual64(a, b) {
  const sa = String(a || '').toLowerCase();
  const sb = String(b || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sa) || !/^[a-f0-9]{64}$/.test(sb)) return false;
  let mismatch = 0;
  for (let i = 0; i < 64; i++) {
    mismatch |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Pure Web Crypto multi-h1 Paddle-Signature verifier (zero node:crypto dependency).
 * Supports secret rotation (multiple h1 values) and configurable timestamp tolerance.
 */
export async function verifyPaddleSignatureDetailed({
  rawBody,
  signatureHeader,
  webhookSecret,
  nowMs = Date.now(),
  toleranceSec = DEFAULT_WEBHOOK_TOLERANCE_SEC,
  maxBytes = DEFAULT_MAX_WEBHOOK_BYTES,
}) {
  if (!webhookSecret) return { ok: false, reason: 'missing_webhook_secret' };
  const rawStr = typeof rawBody === 'string' ? rawBody : textDecoder.decode(rawBody);
  const byteLen = getUtf8ByteLength(rawStr);
  if (byteLen === 0 || byteLen > maxBytes) {
    return { ok: false, reason: 'invalid_payload_size', byteLen };
  }

  const { ts, h1List } = parsePaddleSignatureHeader(signatureHeader);
  if (!/^\d{10}$/.test(ts)) return { ok: false, reason: 'invalid_timestamp_format' };
  if (h1List.length === 0) return { ok: false, reason: 'missing_h1_signature' };

  const skewSec = Math.abs(Math.floor(nowMs / 1000) - Number(ts));
  if (skewSec > toleranceSec) {
    return { ok: false, reason: 'timestamp_out_of_tolerance', skewSec, toleranceSec };
  }

  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(String(webhookSecret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, textEncoder.encode(`${ts}:${rawStr}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, '0')).join('');

  // Evaluate all h1 candidates without short-circuiting on failure timing
  let matched = false;
  for (const candidate of h1List) {
    if (constantTimeHexEqual64(candidate, expectedHex)) matched = true;
  }
  return matched
    ? { ok: true, ts: Number(ts), skewSec, byteLen }
    : { ok: false, reason: 'signature_mismatch', ts: Number(ts), skewSec };
}

/**
 * Backward-compatible boolean wrapper for existing billing.test.mjs callers.
 */
export async function verifyPaddleSignature(raw, header, secret, nowMs = Date.now(), toleranceSec = DEFAULT_WEBHOOK_TOLERANCE_SEC) {
  const res = await verifyPaddleSignatureDetailed({
    rawBody: raw,
    signatureHeader: header,
    webhookSecret: secret,
    nowMs,
    toleranceSec,
  });
  return res.ok;
}

/**
 * Environment-aware Paddle API client (supports sandbox and live with strict origin lock).
 */
export async function paddleApiRequest(env, path, options = {}) {
  let stage = 'configuration';
  let upstreamStatus = null;

  try {
    const cfg = billingConfig(env);
    stage = 'url_construction';
    const url = new URL(`${cfg.baseUrl}${path}`);
    if (url.origin !== cfg.baseUrl) {
      throw new Error('PADDLE_INVALID_ORIGIN');
    }

    const headers = new Headers({
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
      ...(options.idempotencyKey ? { 'Paddle-Idempotency-Key': options.idempotencyKey } : {}),
    });

    const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 20000)
      : 10000;
    const signal = options.signal || AbortSignal.timeout(timeoutMs);

    stage = 'network_execution';
    const response = await fetch(new Request(url.toString(), {
      method: options.method || 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
      redirect: 'manual',
    }));

    upstreamStatus = response.status;
    if (response.status >= 300 && response.status < 400) {
      const err = new Error('PADDLE_UNEXPECTED_REDIRECT');
      err.status = response.status;
      throw err;
    }

    const result = await response.json().catch(() => ({}));
    if (!response.ok || result?.data === undefined) {
      const safeId = (v) => (typeof v === 'string' && /^[a-zA-Z0-9_.\[\]-]{1,120}$/.test(v) ? v : null);
      const pe = result?.error;
      console.error('[PADDLE_API_REJECTION]', JSON.stringify({
        status: response.status,
        type: safeId(pe?.type),
        code: safeId(pe?.code),
        requestId: safeId(result?.meta?.request_id),
        fields: Array.isArray(pe?.errors) ? pe.errors.slice(0, 20).map((item) => ({ field: safeId(item?.field) })) : [],
      }));
      const err = new Error(response.status >= 400 && response.status < 500 ? 'PADDLE_REQUEST_REJECTED' : 'PADDLE_UPSTREAM_UNAVAILABLE');
      err.status = response.status;
      err.isDefiniteRejection = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
      err.providerCode = safeId(pe?.code);
      throw err;
    }

    return options.returnMeta ? { data: result.data, meta: result.meta || null } : result.data;
  } catch (err) {
    console.error('[PADDLE_REQUEST_FAILURE]', JSON.stringify({
      stage,
      errorType: err?.name || 'Error',
      internalCode: /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '') ? err.message : 'UNCLASSIFIED_ERROR',
      upstreamStatus,
      responseReceived: upstreamStatus !== null,
    }));
    throw err;
  }
}

export async function paddleSandboxRequest(env, path, options = {}) {
  return paddleApiRequest(env, path, options);
}

/**
 * Verifies canonical transaction association & commercial invariants.
 * Supports both legacy `eboto_*` custom_data keys and minimized opaque `orderId` + `environment` keys.
 */
export function diagnoseTransactionMismatch(tx, order, options = {}) {
  const meta = tx?.custom_data;
  const items = tx?.items;
  const item = Array.isArray(items) && items.length === 1 ? items[0] : null;
  const expectedEnv = order?.environment || 'sandbox';
  let payment = null;
  if (order?.price?.version) {
    try { payment = resolveOrderPayment(order); } catch { payment = null; }
  }
  const orderIdInMeta = meta?.eboto_order_id || meta?.orderId || null;
  const envInMeta = meta?.eboto_environment || meta?.environment || null;
  const allowedDiscounts = options.allowedDiscountIds || [];

  const checks = {
    txIdFormat: /^txn_[a-z0-9]{26}$/.test(tx?.id || ''),
    canonicalTxIdMatch: !order?.transactionId || !options.requireBoundTxId || tx?.id === order.transactionId,
    orderIdMatch: orderIdInMeta === (order?.id || order?.orderId),
    uidMatch: !meta?.eboto_uid || meta.eboto_uid === order?.uid,
    planMatch: !meta?.eboto_plan || meta.eboto_plan === order?.plan?.code,
    envMatch: envInMeta === expectedEnv,
    collectionModeAuto: tx?.collection_mode === 'automatic',
    singleItem: Array.isArray(items) && items.length === 1,
    quantityOne: item?.quantity === 1,
    originAllowed: !options.expectedOrigin || !tx?.origin || tx.origin === options.expectedOrigin,
    discountAllowed: !tx?.discount_id || allowedDiscounts.includes(tx.discount_id),
  };

  if (order?.price?.version) {
    checks.paymentResolved = Boolean(payment);
    checks.txCurrencyMatch = Boolean(payment) && tx?.currency_code === payment.currency;
    checks.productIdMatch = item?.price?.product_id === order?.price?.productId;
    checks.billingCycleNull = item?.price?.billing_cycle === null;
    checks.qtyMinOne = item?.price?.quantity?.minimum === 1;
    checks.qtyMaxOne = item?.price?.quantity?.maximum === 1;
    checks.unitCurrencyMatch = Boolean(payment) && item?.price?.unit_price?.currency_code === payment.currency;
    checks.unitAmountMatch = Boolean(payment) && item?.price?.unit_price?.amount === String(payment.amountMinor);
  } else {
    checks.legacyPriceIdMatch = item?.price?.id === order?.price?.priceId;
  }

  const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  return {
    failed,
    txCurrency: tx?.currency_code || null,
    expectedCurrency: payment?.currency || order?.price?.currency || null,
    txUnitAmount: item?.price?.unit_price?.amount ?? null,
    expectedUnitAmount: payment ? String(payment.amountMinor) : null,
    txProductId: item?.price?.product_id || null,
    expectedProductId: order?.price?.productId || null,
  };
}

export function transactionMatchesOrder(tx, order, options = {}) {
  const diag = diagnoseTransactionMismatch(tx, order, options);
  return diag.failed.length === 0;
}

export function regionalItem(plan, price) {
  const payment = resolveOrderPayment({ price });
  if (!isPaddleSupportedCurrency(payment.currency)) {
    throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');
  }
  const minCheck = assertMeetsPaddleMinimum(payment.amountMinor, payment.currency);
  if (!minCheck.ok) {
    throw new Error('BILLING_INVALID_PRICE');
  }
  return {
    quantity: 1,
    price: {
      product_id: price.productId,
      description: 'E-Boto ' + plan.name + ' (one election)',
      name: 'E-Boto ' + plan.name,
      billing_cycle: null,
      tax_mode: 'external',
      unit_price: {
        amount: String(payment.amountMinor),
        currency_code: payment.currency,
      },
      quantity: { minimum: 1, maximum: 1 },
    },
  };
}

export function previewTotals(tx, price, options = {}) {
  const allowDiscount = Boolean(options?.allowDiscount);
  const payment = resolveOrderPayment({ price });
  const totals = tx?.details?.totals;
  const read = (k) => {
    const n = totals?.[k];
    if (typeof n !== 'string' || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n))) {
      throw new Error('BILLING_PRICE_MISMATCH');
    }
    return Number(n);
  };
  const subtotalMinor = read('subtotal');
  const taxMinor = read('tax');
  const totalMinor = read('total');
  const discountMinor = read('discount');
  const paymentTotals = {
    currency: payment.currency,
    subtotalMinor,
    taxMinor,
    totalMinor,
    ...(discountMinor > 0 ? { discountMinor } : {}),
  };
  const discountValid = allowDiscount
    ? (discountMinor >= 0 && discountMinor <= subtotalMinor)
    : discountMinor === 0;

  if (
    (totals.currency_code || tx.currency_code) !== payment.currency
    || subtotalMinor !== payment.amountMinor
    || !discountValid
    || subtotalMinor - discountMinor + taxMinor !== totalMinor
  ) {
    throw new Error('BILLING_PRICE_MISMATCH');
  }
  const displayTotals = computeDisplayPreviewTotals(paymentTotals, price, { taxMode: 'external' });
  return {
    currency: paymentTotals.currency,
    subtotalMinor: paymentTotals.subtotalMinor,
    taxMinor: paymentTotals.taxMinor,
    totalMinor: paymentTotals.totalMinor,
    taxMode: 'external',
    payment: paymentTotals,
    display: displayTotals,
  };
}

export function diagnoseCompletedMismatch(tx, order, options = {}) {
  const txDiag = diagnoseTransactionMismatch(tx, order, options);
  const totals = tx?.details?.totals || null;
  let totalsError = null;
  const allowDiscount = options.allowDiscount ?? (
    order?.environment === 'sandbox' || (Array.isArray(options.allowedDiscountIds) && options.allowedDiscountIds.length > 0 && options.allowedDiscountIds.includes(tx?.discount_id))
  );
  if (order?.price?.version) {
    try { previewTotals(tx, order.price, { allowDiscount }); } catch (e) { totalsError = e?.message || 'TOTALS_ERROR'; }
  }
  return {
    txStatus: tx?.status || null,
    txMismatchFields: txDiag.failed,
    totalsError,
    totalsCurrency: totals?.currency_code || null,
    subtotal: totals?.subtotal ?? null,
    tax: totals?.tax ?? null,
    discount: totals?.discount ?? null,
    total: totals?.total ?? null,
    balance: totals?.balance ?? null,
    credit: totals?.credit ?? null,
    expectedCurrency: txDiag.expectedCurrency,
    expectedAmount: txDiag.expectedUnitAmount,
  };
}

export function completedMatches(tx, order, options = {}) {
  if (tx?.status !== 'completed' || !transactionMatchesOrder(tx, order, options)) return false;
  if (!order.price.version) return true;
  try {
    const allowDiscount = options.allowDiscount ?? (
      order.environment === 'sandbox' || (Array.isArray(options.allowedDiscountIds) && options.allowedDiscountIds.includes(tx?.discount_id))
    );
    previewTotals(tx, order.price, { allowDiscount });
    return tx.details.totals.balance === '0' && tx.details.totals.credit === '0';
  } catch {
    return false;
  }
}

export function extractSettledTotals(tx) {
  const totals = tx?.details?.totals;
  const currency = totals?.currency_code || tx?.currency_code;
  if (!totals || !currency || !/^[A-Z]{3}$/.test(currency)) return null;
  const read = (k) => {
    const n = totals?.[k];
    if (typeof n !== 'string' || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n))) return null;
    return Number(n);
  };
  const subtotalMinor = read('subtotal');
  const taxMinor = read('tax');
  const totalMinor = read('total');
  const discountMinor = read('discount') ?? 0;
  const balanceMinor = read('balance') ?? 0;
  const creditMinor = read('credit') ?? 0;
  if (subtotalMinor === null || taxMinor === null || totalMinor === null) return null;
  return { currency, subtotalMinor, discountMinor, taxMinor, totalMinor, balanceMinor, creditMinor };
}

/**
 * Immutable financial ledger entry builder (native minor units as integer strings).
 */
export function buildLedgerEntry({
  entryId,
  orderId,
  purchaseIntentId,
  paddleTransactionId,
  paddleAdjustmentId = null,
  eventType,
  currency,
  amountMinor,
  direction,
  occurredAt,
  environment,
  sourceEventId = null,
}) {
  const cur = normalizeCurrency(currency);
  if (!cur) throw new Error('LEDGER_INVALID_CURRENCY');
  const amtStr = String(amountMinor).trim();
  if (!/^\d+$/.test(amtStr)) throw new Error(`LEDGER_NON_INTEGER_MINOR_AMOUNT:${amountMinor}`);
  if (direction !== 'debit' && direction !== 'credit') throw new Error('LEDGER_INVALID_DIRECTION');

  return Object.freeze({
    entryId: String(entryId),
    orderId: String(orderId),
    purchaseIntentId: String(purchaseIntentId || orderId),
    paddleTransactionId: String(paddleTransactionId),
    paddleAdjustmentId: paddleAdjustmentId ? String(paddleAdjustmentId) : null,
    eventType: String(eventType),
    currency: cur,
    decimals: getMinorUnitExponent(cur),
    amountMinor: amtStr,
    direction,
    occurredAt: String(occurredAt || new Date().toISOString()),
    environment: String(environment),
    sourceEventId: sourceEventId ? String(sourceEventId) : null,
    immutable: true,
  });
}

/**
 * Per-currency reconciliation residual: R_c = M_provider(c) - M_internal(c).
 * Never sums unrelated currencies together.
 */
export function reconcileCurrencyBuckets(providerTotalsByCurrency, internalLedgerEntries) {
  const internalByCurrency = new Map();
  for (const entry of internalLedgerEntries || []) {
    if (!entry) continue;
    const cur = normalizeCurrency(entry.currency);
    if (!cur) continue;
    const amt = BigInt(String(entry.amountMinor));
    const signed = entry.direction === 'credit' ? amt : -amt;
    internalByCurrency.set(cur, (internalByCurrency.get(cur) ?? 0n) + signed);
  }

  const allCurrencies = new Set([
    ...Object.keys(providerTotalsByCurrency || {}).map(normalizeCurrency).filter(Boolean),
    ...internalByCurrency.keys(),
  ]);

  const results = [];
  let balanced = true;
  for (const cur of Array.from(allCurrencies).sort()) {
    const providerMinor = BigInt(String(providerTotalsByCurrency?.[cur] ?? '0'));
    const internalMinor = internalByCurrency.get(cur) ?? 0n;
    const residualMinor = providerMinor - internalMinor;
    const ok = residualMinor === 0n;
    if (!ok) balanced = false;
    results.push({
      currency: cur,
      providerMinor: providerMinor.toString(),
      internalMinor: internalMinor.toString(),
      residualMinor: residualMinor.toString(),
      balanced: ok,
    });
  }

  return { balanced, currencies: results };
}

/**
 * Allowlisted public DTO for customer-facing order responses.
 * Never leaks UID, email, internal Firestore metadata, or raw provider payloads.
 */
export function publicOrder(order) {
  const stale = (['created', 'checkout_ready'].includes(order.status) && order.price?.version !== PRICING_VERSION)
    || order.status === 'expired'
    || (order.status === 'created' && !(Date.parse(order.expiresAt) > Date.now()));
  let display = null;
  let payment = null;
  try { display = resolveOrderDisplay(order); } catch { display = null; }
  try { payment = resolveOrderPayment(order); } catch { payment = null; }
  const isSandbox = (order.environment || 'sandbox') === 'sandbox';
  return {
    id: order.id || order.orderId,
    stale,
    plan: {
      id: order.plan.id,
      code: order.plan.code,
      name: order.plan.name,
      maxVoters: order.plan.maxVoters,
      maxRegisteredVoters: order.plan.maxVoters,
    },
    quantity: 1,
    preview: order.preview || null,
    expiresAt: order.expiresAt || null,
    organizationName: order.organizationName || null,
    status: order.status,
    P_o: order.P_o || null,
    A_o: order.A_o || null,
    B_o: order.B_o || null,
    D_o: order.D_o || null,
    R_o: order.R_o || null,
    customerMessage: order.customerMessage || null,
    price: order.price ? {
      currency: order.price.currency,
      amountMinor: order.price.amountMinor,
      displayCurrency: order.price.displayCurrency || display?.currency || null,
      displayAmountMinor: order.price.displayAmountMinor ?? display?.amountMinor ?? null,
      paymentCurrency: order.price.paymentCurrency || payment?.currency || null,
      paymentAmountMinor: order.price.paymentAmountMinor ?? payment?.amountMinor ?? null,
      country: order.price.country || null,
      version: order.price.version || null,
      currencyConverted: Boolean(order.price.currencyConverted),
      fx: order.price.fx || null,
    } : null,
    display,
    payment,
    fx: order.fx || order.price?.fx || null,
    transactionId: order.transactionId || order.paddleTransactionId || null,
    createdAtMs: order.createdAtMs,
    updatedAtMs: order.updatedAtMs,
    environment: order.environment || 'sandbox',
    settledTotals: order.settledTotals || null,
    paymentVerified: order.status === 'paid' || order.P_o === 'PAID' || order.P_o === 'PARTIALLY_REFUNDED',
    sandbox: isSandbox,
  };
}

export function errorResponse(c, code, status = 400) {
  return c.json({ error: code.replaceAll('_', ' ').toLowerCase(), code }, status);
}

// Never project from a truncated adjustment history or treat an invalid response as empty.
export async function listPaddleAdjustments(env, txId) {
  const cfg = billingConfig(env);
  const items = [];
  let path = '/adjustments?transaction_id=' + encodeURIComponent(txId);
  for (let page = 0; page < 20; page++) {
    const { data, meta } = await paddleApiRequest(env, path, { timeoutMs: 5000, returnMeta: true });
    if (!Array.isArray(data) || data.some(a => a.transaction_id && a.transaction_id !== txId)) {
      throw new Error('BILLING_ADJUSTMENTS_INVALID');
    }
    items.push(...data);
    if (!meta?.pagination?.has_more) return items;
    const next = new URL(meta.pagination.next);
    if (next.origin !== cfg.baseUrl || next.pathname !== '/adjustments' ||
        next.searchParams.get('transaction_id') !== txId) throw new Error('BILLING_ADJUSTMENTS_INVALID');
    path = next.pathname + next.search;
  }
  throw new Error('BILLING_ADJUSTMENTS_INCOMPLETE');
}

// Only an explicitly complete provider scan may release an uncertain checkout.
export async function findPaddleOrder(env, orderId) {
  const cfg = billingConfig(env);
  let path = '/transactions?order_by=created_at[DESC]&per_page=50';
  for (let page = 0; page < 20; page++) {
    const { data, meta } = await paddleApiRequest(env, path, { timeoutMs: 8000, returnMeta: true });
    if (!Array.isArray(data)) break;
    const found = data.find(tx => [tx?.custom_data?.orderId, tx?.custom_data?.eboto_order_id,
      tx?.custom_data?.purchaseIntentId].includes(orderId));
    if (found) return { found, scanComplete: false };
    if (meta?.pagination?.has_more === false) return { found: null, scanComplete: true };
    if (!meta?.pagination?.has_more || !meta.pagination.next) break;
    const next = new URL(meta.pagination.next);
    if (next.origin !== cfg.baseUrl || next.pathname !== '/transactions') break;
    path = next.pathname + next.search;
  }
  return { found: null, scanComplete: false };
}
