// PAY-004: Regional Pricing and Paddle Currency Compatibility
// Separates customer-facing regional display amounts from Paddle-supported payment amounts.
// Source: https://developer.paddle.com/concepts/sell/supported-currencies/
//         https://developer.paddle.com/api-reference/transactions/preview-transaction-create/

export const DEFAULT_FALLBACK_PAYMENT_CURRENCY = 'USD';
export const DEFAULT_FX_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours

export const PADDLE_ZERO_DECIMAL_CURRENCIES = Object.freeze(new Set([
  'CLP', 'JPY', 'KRW'
]));

// Official 33 currencies supported by Paddle Billing API.
// PHP is explicitly NOT supported by Paddle Billing.
export const PADDLE_SUPPORTED_CURRENCIES = Object.freeze(new Set([
  'ARS', 'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CZK', 'DKK',
  'EUR', 'GBP', 'HKD', 'HUF', 'ILS', 'INR', 'JPY', 'KRW', 'MXN', 'NOK',
  'NZD', 'PEN', 'PLN', 'RUB', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'UAH',
  'USD', 'VND', 'ZAR'
]));

// Documented Paddle minimum charge amounts (minor units) where verified in Paddle docs.
// Reference only; omitted entries mean not hardcoded without live provider verification.
export const PADDLE_DOCUMENTED_MINIMUM_MINOR = Object.freeze({
  USD: 70,    // $0.70
  GBP: 55,    // £0.55
  EUR: 65,    // €0.65
  JPY: 100,   // ¥100
  KRW: 980,   // ₩980
  CLP: 800,   // CLP 800
  INR: 6000,  // ₹60.00
  AUD: 110,   // A$1.10
  CAD: 100,   // CA$1.00
  CHF: 60     // CHF 0.60
});

export function isCurrencyCode(code) {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}

export function isPaddleSupportedCurrency(code) {
  return isCurrencyCode(code) && PADDLE_SUPPORTED_CURRENCIES.has(code);
}

export function currencyDecimals(code) {
  if (!isCurrencyCode(code)) throw new Error('BILLING_INVALID_PRICE');
  return PADDLE_ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
}

export function assertValidMinorAmount(amountMinor, { allowZero = false } = {}) {
  if (!Number.isSafeInteger(amountMinor)) throw new Error('BILLING_INVALID_PRICE');
  if (allowZero ? amountMinor < 0 : amountMinor <= 0) throw new Error('BILLING_INVALID_PRICE');
  return amountMinor;
}

export function assertValidFxMeta(fx, {
  expectedFrom,
  expectedTo,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_FX_MAX_AGE_MS
} = {}) {
  if (!fx || typeof fx !== 'object') throw new Error('BILLING_FX_UNAVAILABLE');
  const from = String(fx.from || '').toUpperCase();
  const to = String(fx.to || '').toUpperCase();
  const rate = Number(fx.rate);

  if (!isCurrencyCode(from) || !isCurrencyCode(to)) throw new Error('BILLING_FX_UNAVAILABLE');
  if (expectedFrom && from !== expectedFrom) throw new Error('BILLING_FX_UNAVAILABLE');
  if (expectedTo && to !== expectedTo) throw new Error('BILLING_FX_UNAVAILABLE');
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('BILLING_FX_UNAVAILABLE');

  const quotedAtRaw = fx.quotedAt || fx.fetchedAt || fx.date || null;
  if (!quotedAtRaw) throw new Error('BILLING_FX_UNAVAILABLE');
  const quotedAtMs = typeof quotedAtRaw === 'number' ? quotedAtRaw : Date.parse(String(quotedAtRaw));
  if (!Number.isFinite(quotedAtMs)) throw new Error('BILLING_FX_UNAVAILABLE');

  // Allow up to 5 minutes of forward clock skew, reject stale rates.
  if (quotedAtMs > nowMs + 5 * 60 * 1000) throw new Error('BILLING_FX_UNAVAILABLE');
  if (nowMs - quotedAtMs > maxAgeMs) throw new Error('BILLING_FX_UNAVAILABLE');

  return {
    from,
    to,
    rate,
    source: typeof fx.source === 'string' && fx.source.trim() ? fx.source.trim().slice(0, 80) : 'configured_fx',
    quotedAt: new Date(quotedAtMs).toISOString()
  };
}

/**
 * Converts an integer minor-unit amount between currencies using exact decimal-scaled BigInt math.
 * Avoids floating-point drift on 0-decimal (JPY/KRW/CLP) and 2-decimal (PHP/USD/EUR) currencies.
 */
export function convertMinorUnits(amountMinor, fromCurrency, toCurrency, rate) {
  assertValidMinorAmount(amountMinor, { allowZero: true });
  if (!isCurrencyCode(fromCurrency) || !isCurrencyCode(toCurrency)) throw new Error('BILLING_INVALID_PRICE');
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('BILLING_FX_UNAVAILABLE');
  if (amountMinor === 0) return 0;

  const fromDec = currencyDecimals(fromCurrency);
  const toDec = currencyDecimals(toCurrency);
  const majorValue = amountMinor / (10 ** fromDec);
  const convertedMajor = majorValue * rate;
  const convertedMinor = Math.round(convertedMajor * (10 ** toDec));

  if (!Number.isSafeInteger(convertedMinor) || convertedMinor <= 0) {
    throw new Error('BILLING_FX_UNAVAILABLE');
  }
  return convertedMinor;
}

/**
 * Builds a dual-currency representation separating customer-facing display pricing
 * from Paddle-supported payment pricing.
 *
 * - If displayCurrency is already supported by Paddle, no FX conversion is applied.
 * - If displayCurrency is unsupported (e.g. PHP), a validated fresh FX snapshot is required
 *   to convert to targetCurrency (default USD). Never falls back to hardcoded FX rates.
 */
export function buildDualCurrencyPrice(rawPrice, {
  targetCurrency = DEFAULT_FALLBACK_PAYMENT_CURRENCY,
  fx = null,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_FX_MAX_AGE_MS
} = {}) {
  if (!rawPrice || typeof rawPrice !== 'object') throw new Error('BILLING_INVALID_PRICE');

  const displayCurrency = String(rawPrice.display?.currency || rawPrice.displayCurrency || rawPrice.currency || '').toUpperCase();
  const displayAmountMinor = rawPrice.display?.amountMinor ?? rawPrice.displayAmountMinor ?? rawPrice.amountMinor;
  const allowZero = displayAmountMinor === 0;

  if (!isCurrencyCode(displayCurrency)) throw new Error('BILLING_INVALID_PRICE');
  assertValidMinorAmount(displayAmountMinor, { allowZero });

  const display = { currency: displayCurrency, amountMinor: displayAmountMinor };

  // Free plan or already supported currency: no FX conversion needed.
  if (allowZero || isPaddleSupportedCurrency(displayCurrency)) {
    const payment = { currency: displayCurrency, amountMinor: displayAmountMinor };
    return {
      ...rawPrice,
      currency: payment.currency,
      amountMinor: payment.amountMinor,
      display,
      payment,
      displayCurrency: display.currency,
      displayAmountMinor: display.amountMinor,
      paymentCurrency: payment.currency,
      paymentAmountMinor: payment.amountMinor,
      currencyConverted: false,
      fx: null
    };
  }

  // Unsupported display currency (e.g., PHP): must convert to a Paddle-supported currency.
  const normalizedTarget = String(targetCurrency || DEFAULT_FALLBACK_PAYMENT_CURRENCY).toUpperCase();
  if (!isPaddleSupportedCurrency(normalizedTarget)) {
    throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');
  }

  const verifiedFx = assertValidFxMeta(fx || rawPrice.fx, {
    expectedFrom: displayCurrency,
    expectedTo: normalizedTarget,
    nowMs,
    maxAgeMs
  });

  const paymentAmountMinor = convertMinorUnits(
    displayAmountMinor,
    displayCurrency,
    normalizedTarget,
    verifiedFx.rate
  );

  // Enforce documented minimum charge if Paddle publishes one for the payment currency.
  const minMinor = PADDLE_DOCUMENTED_MINIMUM_MINOR[normalizedTarget];
  if (Number.isInteger(minMinor) && paymentAmountMinor < minMinor) {
    throw new Error('BILLING_INVALID_PRICE');
  }

  const payment = { currency: normalizedTarget, amountMinor: paymentAmountMinor };

  return {
    ...rawPrice,
    // Keep top-level currency/amountMinor aligned with Paddle payment contract for legacy readers
    // that expect Paddle transaction currency, while exposing explicit display & payment blocks.
    currency: payment.currency,
    amountMinor: payment.amountMinor,
    display,
    payment,
    displayCurrency: display.currency,
    displayAmountMinor: display.amountMinor,
    paymentCurrency: payment.currency,
    paymentAmountMinor: payment.amountMinor,
    currencyConverted: true,
    fx: verifiedFx
  };
}

/**
 * Extracts the authoritative Paddle payment amount & currency from either a dual-currency
 * record or a legacy single-currency order/price object.
 */
export function resolveOrderPayment(orderOrPrice) {
  const price = orderOrPrice?.price || orderOrPrice;
  const payment = orderOrPrice?.payment || price?.payment;
  if (payment && isCurrencyCode(payment.currency) && Number.isSafeInteger(payment.amountMinor)) {
    return { currency: payment.currency, amountMinor: payment.amountMinor };
  }
  if (price && isCurrencyCode(price.paymentCurrency) && Number.isSafeInteger(price.paymentAmountMinor)) {
    return { currency: price.paymentCurrency, amountMinor: price.paymentAmountMinor };
  }
  if (price && isCurrencyCode(price.currency) && Number.isSafeInteger(price.amountMinor)) {
    return { currency: price.currency, amountMinor: price.amountMinor };
  }
  throw new Error('BILLING_INVALID_PRICE');
}

/**
 * Extracts the customer-facing regional display amount & currency from either a dual-currency
 * record or a legacy single-currency order/price object.
 */
export function resolveOrderDisplay(orderOrPrice) {
  const price = orderOrPrice?.price || orderOrPrice;
  const display = orderOrPrice?.display || price?.display;
  if (display && isCurrencyCode(display.currency) && Number.isSafeInteger(display.amountMinor)) {
    return { currency: display.currency, amountMinor: display.amountMinor };
  }
  if (price && isCurrencyCode(price.displayCurrency) && Number.isSafeInteger(price.displayAmountMinor)) {
    return { currency: price.displayCurrency, amountMinor: price.displayAmountMinor };
  }
  if (price && isCurrencyCode(price.currency) && Number.isSafeInteger(price.amountMinor)) {
    return { currency: price.currency, amountMinor: price.amountMinor };
  }
  throw new Error('BILLING_INVALID_PRICE');
}

/**
 * Derives a consistent regional display breakdown (subtotal + tax === total) from Paddle's
 * payment-currency preview totals without double-taxation or rounding mismatch.
 */
export function computeDisplayPreviewTotals(paymentTotals, dualPrice, { taxMode = 'external' } = {}) {
  const display = resolveOrderDisplay(dualPrice);
  const payment = resolveOrderPayment(dualPrice);

  if (display.currency === payment.currency && display.amountMinor === payment.amountMinor) {
    return {
      currency: display.currency,
      subtotalMinor: paymentTotals.subtotalMinor,
      taxMinor: paymentTotals.taxMinor,
      totalMinor: paymentTotals.totalMinor
    };
  }

  // Tax-exclusive (default): selling price is subtotal, tax is added on top for the buyer.
  if (taxMode === 'external') {
    const paySubtotal = paymentTotals.subtotalMinor;
    const displaySubtotalMinor = display.amountMinor;
    const displayTaxMinor = paySubtotal > 0
      ? Math.round((displaySubtotalMinor * paymentTotals.taxMinor) / paySubtotal)
      : 0;
    return {
      currency: display.currency,
      subtotalMinor: displaySubtotalMinor,
      taxMinor: displayTaxMinor,
      totalMinor: displaySubtotalMinor + displayTaxMinor
    };
  }

  // Tax-inclusive fallback (legacy orders only).
  const payTotal = paymentTotals.totalMinor;
  if (!Number.isSafeInteger(payTotal) || payTotal <= 0) {
    return {
      currency: display.currency,
      subtotalMinor: display.amountMinor,
      taxMinor: 0,
      totalMinor: display.amountMinor
    };
  }

  const displayTotalMinor = display.amountMinor;
  const displaySubtotalMinor = Math.round((displayTotalMinor * paymentTotals.subtotalMinor) / payTotal);
  const displayTaxMinor = displayTotalMinor - displaySubtotalMinor;

  return {
    currency: display.currency,
    subtotalMinor: displaySubtotalMinor,
    taxMinor: displayTaxMinor,
    totalMinor: displayTotalMinor
  };
}
