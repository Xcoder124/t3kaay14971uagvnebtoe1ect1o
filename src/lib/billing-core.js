// PAY-002 / PAY-004: one-time institutional orders, deliberately restricted to Paddle SANDBOX.
import { PRICING_VERSION } from './regional-pricing.js';
import {
  computeDisplayPreviewTotals,
  isPaddleSupportedCurrency,
  resolveOrderDisplay,
  resolveOrderPayment
} from './payment-currency.js';

const PLANS = Object.freeze([
  { id: 0, code: 'free', name: 'Free', maxVoters: 50, maxRegisteredVoters: 50 },
  { id: 1, code: 'essential', name: 'Essential', maxVoters: 1000, maxRegisteredVoters: 1000 },
  { id: 2, code: 'standard', name: 'Standard', maxVoters: 3500, maxRegisteredVoters: 3500 },
  { id: 3, code: 'professional', name: 'Professional', maxVoters: 7000, maxRegisteredVoters: 7000 },
  { id: 4, code: 'institutional', name: 'Institutional', maxVoters: 15000, maxRegisteredVoters: 15000 }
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
  let stage = 'configuration';
  let upstreamStatus = null;

  try {
    const { baseUrl } = billingConfig(env);

    stage = 'url_construction';
    const url = new URL(`${baseUrl}${path}`);

    if (url.origin !== 'https://sandbox-api.paddle.com') {
      throw new Error('PADDLE_INVALID_ORIGIN');
    }

    stage = 'header_construction';
    const headers = new Headers({
      Authorization: `Bearer ${env.PADDLE_SANDBOX_API_KEY}`,
      'Content-Type': 'application/json',
      ...(options.idempotencyKey
        ? { 'Paddle-Idempotency-Key': options.idempotencyKey }
        : {})
    });

    stage = 'body_serialization';
    const body = options.body
      ? JSON.stringify(options.body)
      : undefined;

    stage = 'timeout_initialization';
    const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, 20000)
      : 12000;
    const signal = AbortSignal.timeout(timeoutMs);

    stage = 'request_construction';
    const request = new Request(url.toString(), {
      method: options.method || 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
      redirect: 'manual'
    });

    stage = 'network_execution';
    const response = await fetch(request);

    upstreamStatus = response.status;

    // Reject redirects without forwarding credentials.
    stage = 'redirect_validation';

    if (response.status >= 300 && response.status < 400) {
      const error = new Error('PADDLE_UNEXPECTED_REDIRECT');
      error.status = response.status;
      throw error;
    }

    stage = 'response_parsing';
    const result = await response.json().catch(() => ({}));

    stage = 'response_validation';

    if (!response.ok || !result?.data) {
      const safeIdentifier = value =>
        typeof value === 'string' &&
        /^[a-zA-Z0-9_.\[\]-]{1,120}$/.test(value)
          ? value
          : null;

      const providerError = result?.error;

      console.error('[PADDLE_API_REJECTION]', JSON.stringify({
        status: response.status,
        type: safeIdentifier(providerError?.type),
        code: safeIdentifier(providerError?.code),
        requestId: safeIdentifier(result?.meta?.request_id),
        fields: Array.isArray(providerError?.errors)
          ? providerError.errors.slice(0, 20).map(item => ({
              field: safeIdentifier(item?.field)
            }))
          : []
      }));

      const error = new Error('PADDLE_UPSTREAM_UNAVAILABLE');
      error.status = response.status;
      throw error;
    }

    return result.data;

  } catch (err) {
    console.error('[PADDLE_REQUEST_FAILURE]', JSON.stringify({
      stage,
      errorType: err?.name || 'Error',
      internalCode: /^[A-Z][A-Z0-9_]{2,80}$/.test(err?.message || '')
        ? err.message
        : 'UNCLASSIFIED_ERROR',
      upstreamStatus,
      responseReceived: upstreamStatus !== null
    }));

    throw err;
  }
}

export function diagnoseTransactionMismatch(tx, order) {
  const meta = tx?.custom_data;
  const items = tx?.items;
  const item = Array.isArray(items) && items.length === 1 ? items[0] : null;
  let payment = null;
  if (order?.price?.version) {
    try { payment = resolveOrderPayment(order); } catch { payment = null; }
  }
  const checks = {
    txIdFormat: /^txn_[a-z0-9]{26}$/.test(tx?.id || ''),
    orderIdMatch: meta?.eboto_order_id === order?.id,
    uidMatch: meta?.eboto_uid === order?.uid,
    planMatch: meta?.eboto_plan === order?.plan?.code,
    envMatch: meta?.eboto_environment === 'sandbox',
    collectionModeAuto: tx?.collection_mode === 'automatic',
    singleItem: Array.isArray(items) && items.length === 1,
    quantityOne: item?.quantity === 1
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
    expectedProductId: order?.price?.productId || null
  };
}

export function transactionMatchesOrder(tx, order) {
  const meta = tx?.custom_data;
  const items = tx?.items;
  let payment = null;
  if (order?.price?.version) {
    try { payment = resolveOrderPayment(order); } catch { return false; }
  }
  return Boolean(tx && /^txn_[a-z0-9]{26}$/.test(tx.id || '') &&
    meta?.eboto_order_id === order.id && meta?.eboto_uid === order.uid &&
    meta?.eboto_plan === order.plan.code && meta?.eboto_environment === 'sandbox' &&
    tx.collection_mode === 'automatic' && Array.isArray(items) && items.length === 1 &&
    items[0].quantity === 1 && (order.price.version ?
      Boolean(payment) &&
      tx.currency_code === payment.currency &&
      items[0].price?.product_id === order.price.productId &&
      items[0].price?.billing_cycle === null &&
      items[0].price?.quantity?.minimum === 1 && items[0].price?.quantity?.maximum === 1 &&
      items[0].price?.unit_price?.currency_code === payment.currency &&
      items[0].price?.unit_price?.amount === String(payment.amountMinor)
      : items[0].price?.id === order.price.priceId));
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
  // Unpaid orders priced by an older formula, or expired before checkout, must be re-quoted.
  const stale = (['created', 'checkout_ready'].includes(order.status) && order.price?.version !== PRICING_VERSION)
    || order.status === 'expired'
    || (order.status === 'created' && !(Date.parse(order.expiresAt) > Date.now()));
  let display = null;
  let payment = null;
  try { display = resolveOrderDisplay(order); } catch { display = null; }
  try { payment = resolveOrderPayment(order); } catch { payment = null; }
  return {
    id: order.id,
    stale,
    plan: {
      id: order.plan.id,
      code: order.plan.code,
      name: order.plan.name,
      maxVoters: order.plan.maxVoters,
      maxRegisteredVoters: order.plan.maxVoters
    },
    quantity: 1,
    preview: order.preview || null,
    expiresAt: order.expiresAt || null,
    organizationName: order.organizationName,
    status: order.status,
    price: order.price,
    display,
    payment,
    fx: order.fx || order.price?.fx || null,
    transactionId: order.transactionId || null,
    createdAtMs: order.createdAtMs,
    updatedAtMs: order.updatedAtMs,
    environment: 'sandbox',
    settledTotals: order.settledTotals || null,
    paymentVerified: order.status === 'paid',
    // These are only sandbox receipts; never claim legal invoice issuance.
    sandbox: true
  };
}
export function errorResponse(c, code, status = 400) {
  return c.json({ error: code.replaceAll('_', ' ').toLowerCase(), code }, status);
}

export function productIdFor(env, plan) {
  let ids; try { ids = JSON.parse(env.PADDLE_SANDBOX_PRODUCT_IDS || '{}'); } catch { throw Error('BILLING_PRODUCT_CONFIG_INVALID'); }
  const id = ids?.[plan.code]; if (!/^pro_[a-z0-9]{26}$/.test(id || '')) throw Error('BILLING_PRODUCT_CONFIG_INVALID'); return id;
}

/**
 * Builds the non-catalog Paddle line item strictly using the validated Paddle-supported
 * payment currency and payment minor-unit amount (never an unsupported regional currency like PHP).
 */
export function regionalItem(plan, price) {
  const payment = resolveOrderPayment({ price });
  if (!isPaddleSupportedCurrency(payment.currency)) {
    throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');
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
        currency_code: payment.currency
      },
      quantity: { minimum: 1, maximum: 1 }
    }
  };
}

/**
 * Validates Paddle preview/transaction totals strictly against the quoted payment currency
 * and exact payment minor-unit amount, then derives a reconciled regional display breakdown
 * so display.subtotalMinor + display.taxMinor === display.totalMinor without double-taxing.
 */
export function previewTotals(tx, price, options = {}) {
  const allowDiscount = Boolean(options?.allowDiscount);
  const payment = resolveOrderPayment({ price });
  const totals = tx?.details?.totals;
  const read = k => {
    const n = totals?.[k];
    if (typeof n !== 'string' || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n))) {
      throw Error('BILLING_PRICE_MISMATCH');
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
    ...(discountMinor > 0 ? { discountMinor } : {})
  };
  const discountValid = allowDiscount
    ? (discountMinor >= 0 && discountMinor <= subtotalMinor)
    : discountMinor === 0;
  // Tax-exclusive: selling price is subtotalMinor; Paddle subtracts any allowed discount and adds taxMinor.
  if (
    (totals.currency_code || tx.currency_code) !== payment.currency ||
    subtotalMinor !== payment.amountMinor ||
    !discountValid ||
    subtotalMinor - discountMinor + taxMinor !== totalMinor
  ) {
    throw Error('BILLING_PRICE_MISMATCH');
  }
  const displayTotals = computeDisplayPreviewTotals(paymentTotals, price, { taxMode: 'external' });
  return {
    // Legacy top-level fields remain aligned with Paddle payment totals
    currency: paymentTotals.currency,
    subtotalMinor: paymentTotals.subtotalMinor,
    taxMinor: paymentTotals.taxMinor,
    totalMinor: paymentTotals.totalMinor,
    taxMode: 'external',
    payment: paymentTotals,
    display: displayTotals
  };
}

export function diagnoseCompletedMismatch(tx, order) {
  const txDiag = diagnoseTransactionMismatch(tx, order);
  const totals = tx?.details?.totals || null;
  let totalsError = null;
  const allowDiscount = order?.environment === 'sandbox';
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
    expectedAmount: txDiag.expectedUnitAmount
  };
}

export function completedMatches(tx, order) {
  if (tx.status !== 'completed' || !transactionMatchesOrder(tx, order)) return false;
  if (!order.price.version) return true; // legacy webhook compatibility only
  try {
    const allowDiscount = order.environment === 'sandbox';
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
  const read = k => {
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
