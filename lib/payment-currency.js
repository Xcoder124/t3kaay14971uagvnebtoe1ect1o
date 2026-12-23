// E-Boto Payment Currency Module (PAY-ENG-FINAL-001)
// Separates ISO 4217 display minor-unit exponents from Paddle-supported settlement currencies.
// Uses exact scaled BigInt rational arithmetic (half-away-from-zero rounding) with zero floating-point drift.
// Sources:
//   https://developer.paddle.com/concepts/sell/supported-currencies/
//   https://developer.paddle.com/api-reference/currencies/list-currencies

export const DEFAULT_FALLBACK_PAYMENT_CURRENCY = 'USD';
export const DEFAULT_FX_MAX_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours

// ISO 4217 zero-decimal currencies (including Paddle-supported CLP, JPY, KRW, VND and regional display currencies).
export const ISO_ZERO_DECIMAL_CURRENCIES = Object.freeze(new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]));

// ISO 4217 three-decimal currencies (none are settled natively by Paddle; must convert to a supported settlement currency).
export const ISO_THREE_DECIMAL_CURRENCIES = Object.freeze(new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
]));

// Paddle zero-decimal currencies (subset of Paddle's 33 supported settlement currencies).
export const PADDLE_ZERO_DECIMAL_CURRENCIES = Object.freeze(new Set([
  'CLP', 'JPY', 'KRW', 'VND',
]));

// Official 33 currencies supported by Paddle Billing API.
// PHP, KWD, UGX, MYR, IDR, etc. are NOT supported by Paddle Billing and must convert to a supported settlement currency.
export const PADDLE_SUPPORTED_CURRENCIES = Object.freeze(new Set([
  'ARS', 'AUD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY', 'COP', 'CZK', 'DKK',
  'EUR', 'GBP', 'HKD', 'HUF', 'ILS', 'INR', 'JPY', 'KRW', 'MXN', 'NOK',
  'NZD', 'PEN', 'PLN', 'RUB', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'UAH',
  'USD', 'VND', 'ZAR',
]));

// Paddle minimum charge amounts in each currency's minor units.
// Entries marked with comments reflect Paddle's published USD ~$0.70-equivalent minimums.
// Currencies without an exact provider-verified minimum fail safely against a conservative positive floor
// and should be refreshed from GET /currencies in hosted qualification (see VERIFY_WITH_PADDLE_API list).
export const PADDLE_DOCUMENTED_MINIMUM_MINOR = Object.freeze({
  ARS: 70000,   // ~USD 0.70 eq (verify live via Paddle /currencies)
  AUD: 110,     // A$1.10 (documented)
  BRL: 400,     // R$4.00 (verify live)
  CAD: 100,     // CA$1.00 (documented)
  CHF: 60,      // CHF 0.60 (documented)
  CLP: 800,     // CLP 800 (documented, 0-dec)
  CNY: 500,     // ¥5.00 (verify live)
  COP: 300000,  // COP 3,000.00 (verify live)
  CZK: 1700,    // CZK 17.00 (verify live)
  DKK: 500,     // DKK 5.00 (verify live)
  EUR: 65,      // €0.65 (documented)
  GBP: 55,      // £0.55 (documented)
  HKD: 550,     // HK$5.50 (verify live)
  HUF: 27000,   // HUF 270.00 (verify live)
  ILS: 270,     // ₪2.70 (verify live)
  INR: 6000,    // ₹60.00 (documented)
  JPY: 100,     // ¥100 (documented, 0-dec)
  KRW: 980,     // ₩980 (documented, 0-dec)
  MXN: 1500,    // MX$15.00 (verify live)
  NOK: 800,     // NOK 8.00 (verify live)
  NZD: 120,     // NZ$1.20 (verify live)
  PEN: 270,     // S/2.70 (verify live)
  PLN: 300,     // PLN 3.00 (verify live)
  RUB: 7000,    // RUB 70.00 (verify live)
  SEK: 800,     // SEK 8.00 (confirm via Paddle list-currencies API)
  SGD: 100,     // SGD 1.00 (confirm via Paddle list-currencies API)
  THB: 2500,    // THB 25.00 (confirm via Paddle list-currencies API)
  TRY: 2500,    // TRY 25.00 (verify live)
  TWD: 2500,    // NT$25.00 (verify live)
  UAH: 3000,    // UAH 30.00 (verify live)
  USD: 70,      // $0.70 (documented)
  VND: 18000,   // ₫18,000 (0-dec, verify live)
  ZAR: 1300,    // R13.00 (verify live)
});

export const MINIMUM_VERIFICATION_STATUS = Object.freeze({
  DOCUMENTED: Object.freeze(['USD', 'GBP', 'EUR', 'JPY', 'KRW', 'CLP', 'INR', 'AUD', 'CAD', 'CHF']),
  REQUIRES_LIVE_API_CHECK: Object.freeze([
    'ARS', 'BRL', 'CNY', 'COP', 'CZK', 'DKK', 'HKD', 'HUF', 'ILS', 'MXN',
    'NOK', 'NZD', 'PEN', 'PLN', 'RUB', 'SEK', 'SGD', 'THB', 'TRY', 'TWD',
    'UAH', 'VND', 'ZAR',
  ]),
});

export const DISPLAY_CURRENCY_DECIMALS = Object.freeze({
  PHP: 2,
  ...Object.fromEntries(Array.from(ISO_ZERO_DECIMAL_CURRENCIES, (c) => [c, 0])),
  ...Object.fromEntries(Array.from(ISO_THREE_DECIMAL_CURRENCIES, (c) => [c, 3])),
});

export function normalizeCurrency(code) {
  const c = String(code || '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : '';
}

export function isCurrencyCode(code) {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}

export function isPaddleSupportedCurrency(code) {
  const c = normalizeCurrency(code);
  return Boolean(c) && PADDLE_SUPPORTED_CURRENCIES.has(c);
}

/**
 * Returns the ISO 4217 minor-unit exponent (0, 2, or 3).
 * Explicitly handles zero-decimal (JPY, KRW, CLP, VND, UGX, etc.)
 * and three-decimal (KWD, BHD, JOD, OMR, TND, IQD, LYD) currencies.
 */
export function getMinorUnitExponent(currency) {
  const c = normalizeCurrency(currency);
  if (!c) throw new Error('BILLING_INVALID_PRICE');
  if (ISO_ZERO_DECIMAL_CURRENCIES.has(c)) return 0;
  if (ISO_THREE_DECIMAL_CURRENCIES.has(c)) return 3;
  return DISPLAY_CURRENCY_DECIMALS[c] ?? 2;
}

/**
 * Backward-compatible alias for getMinorUnitExponent().
 */
export function currencyDecimals(code) {
  return getMinorUnitExponent(code);
}

/**
 * Returns Paddle API unit exponent (separate from ISO metadata where needed).
 * Paddle Billing API represents supported zero-decimal currencies (CLP, JPY, KRW, VND) with 0 decimals,
 * and other supported currencies with 2 decimals.
 */
export function getPaddleUnitExponent(currency) {
  const c = normalizeCurrency(currency);
  if (!isPaddleSupportedCurrency(c)) {
    throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');
  }
  return PADDLE_ZERO_DECIMAL_CURRENCIES.has(c) ? 0 : 2;
}

export function resolvePaymentCurrency(displayCurrency, fallback = DEFAULT_FALLBACK_PAYMENT_CURRENCY) {
  const display = normalizeCurrency(displayCurrency);
  if (display && isPaddleSupportedCurrency(display)) {
    return { paymentCurrency: display, usedFallback: false, reason: 'supported_display_currency' };
  }
  const fb = normalizeCurrency(fallback);
  if (!isPaddleSupportedCurrency(fb)) {
    throw new Error('BILLING_UNSUPPORTED_PAYMENT_CURRENCY');
  }
  return {
    paymentCurrency: fb,
    usedFallback: true,
    reason: display === 'PHP' ? 'php_not_supported_by_paddle' : 'display_currency_unsupported',
  };
}

export function assertValidMinorAmount(amountMinor, { allowZero = false } = {}) {
  if (!Number.isSafeInteger(amountMinor)) throw new Error('BILLING_INVALID_PRICE');
  if (allowZero ? amountMinor < 0 : amountMinor <= 0) throw new Error('BILLING_INVALID_PRICE');
  return amountMinor;
}

/**
 * Parses a decimal rate string, finite positive number, or BigInt into an exact rational:
 * value = num / 10^scale (using BigInt).
 */
export function parseDecimalToRational(rateInput) {
  let str;
  if (typeof rateInput === 'bigint') {
    if (rateInput <= 0n) throw new Error('BILLING_FX_UNAVAILABLE');
    return { num: rateInput, scale: 0 };
  }
  if (typeof rateInput === 'number') {
    if (!Number.isFinite(rateInput) || rateInput <= 0) throw new Error('BILLING_FX_UNAVAILABLE');
    str = rateInput.toString();
  } else {
    str = String(rateInput ?? '').trim();
  }
  const match = str.match(/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) throw new Error('BILLING_FX_UNAVAILABLE');
  const intPart = match[1];
  const fracPart = match[2] || '';
  const exp = match[3] ? Number.parseInt(match[3], 10) : 0;
  const digits = BigInt(intPart + fracPart);
  if (digits <= 0n) throw new Error('BILLING_FX_UNAVAILABLE');

  const rawScale = fracPart.length - exp;
  if (rawScale >= 0) {
    return { num: digits, scale: rawScale };
  }
  return { num: digits * (10n ** BigInt(-rawScale)), scale: 0 };
}

/**
 * Exact BigInt division with half-away-from-zero rounding.
 */
export function divRoundHalfAwayFromZero(numerator, denominator) {
  if (denominator <= 0n) throw new Error('DIVISION_BY_NON_POSITIVE');
  const negative = numerator < 0n;
  const absNum = negative ? -numerator : numerator;
  const q = absNum / denominator;
  const r = absNum % denominator;
  const rounded = r * 2n >= denominator ? q + 1n : q;
  return negative ? -rounded : rounded;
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
 * Exact BigInt minor-unit conversion (returns string when input is string/bigint, number when input is number).
 * Never uses floating-point multiplication for final monetary values.
 */
export function convertMinorUnitsExact(amountMinor, fromCurrency, toCurrency, fxRate) {
  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(toCurrency);
  if (!from || !to) throw new Error('BILLING_INVALID_PRICE');

  const amtStr = typeof amountMinor === 'bigint' ? amountMinor.toString() : String(amountMinor).trim();
  if (!/^-?\d+$/.test(amtStr)) {
    throw new Error('BILLING_INVALID_PRICE');
  }
  const amtBig = BigInt(amtStr);
  if (amtBig === 0n) return '0';
  if (from === to) return amtBig.toString();

  const fromExp = getMinorUnitExponent(from);
  const toExp = getMinorUnitExponent(to);
  const { num: rateNum, scale: rateScale } = parseDecimalToRational(fxRate);

  const numerator = amtBig * rateNum * (10n ** BigInt(toExp));
  const denominator = (10n ** BigInt(fromExp)) * (10n ** BigInt(rateScale));
  return divRoundHalfAwayFromZero(numerator, denominator).toString();
}

/**
 * Backward-compatible convertMinorUnits: returns safe integer number when given number,
 * exact BigInt string when given string or bigint. Uses exact BigInt rational math internally.
 */
export function convertMinorUnits(amountMinor, fromCurrency, toCurrency, rate) {
  const returnAsString = typeof amountMinor === 'string' || typeof amountMinor === 'bigint';
  if (!returnAsString) {
    assertValidMinorAmount(amountMinor, { allowZero: true });
    if (amountMinor === 0) return 0;
  }
  const exactStr = convertMinorUnitsExact(amountMinor, fromCurrency, toCurrency, rate);
  if (returnAsString) return exactStr;
  const num = Number(exactStr);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error('BILLING_FX_UNAVAILABLE');
  }
  return num;
}

/**
 * Checks whether an amount in minor units meets Paddle's minimum transaction amount.
 */
export function assertMeetsPaddleMinimum(amountMinor, currency, customMinimums = null) {
  const c = normalizeCurrency(currency);
  if (!c || !isPaddleSupportedCurrency(c)) {
    return { ok: false, reason: 'unsupported_payment_currency', minMinor: null, actualMinor: String(amountMinor) };
  }
  const table = customMinimums || PADDLE_DOCUMENTED_MINIMUM_MINOR;
  const min = table[c];
  const amtStr = String(amountMinor).trim();
  if (!/^-?\d+$/.test(amtStr)) {
    return { ok: false, reason: 'invalid_amount', minMinor: min ?? 1, actualMinor: amtStr };
  }
  const amt = BigInt(amtStr);
  if (amt <= 0n) {
    return { ok: false, reason: 'non_positive_amount', minMinor: min ?? 1, actualMinor: amt.toString() };
  }
  if (min !== undefined && amt < BigInt(min)) {
    return { ok: false, reason: 'below_paddle_minimum', minMinor: min, actualMinor: amt.toString() };
  }
  return { ok: true, minMinor: min ?? null, actualMinor: amt.toString() };
}

export function assertFreshFxTimestamp(fetchedAtMs, nowMs = Date.now(), maxAgeMs = DEFAULT_FX_MAX_AGE_MS) {
  const ageMs = nowMs - Number(fetchedAtMs);
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return { ok: false, reason: 'invalid_fx_timestamp', ageMs: null };
  }
  if (ageMs > maxAgeMs) {
    return { ok: false, reason: 'fx_rate_stale', ageMs, maxAgeMs };
  }
  return { ok: true, ageMs, maxAgeMs };
}

/**
 * Formats an integer minor-unit string into a canonical decimal string without float loss.
 */
export function formatMinorToMajorString(amountMinor, currency) {
  const exp = getMinorUnitExponent(currency);
  const str = String(amountMinor).trim();
  if (!/^-?\d+$/.test(str)) throw new Error('BILLING_INVALID_PRICE');
  const negative = str.startsWith('-');
  const digits = negative ? str.slice(1) : str;
  if (exp === 0) return (negative ? '-' : '') + digits;
  const padded = digits.padStart(exp + 1, '0');
  const intPart = padded.slice(0, padded.length - exp);
  const fracPart = padded.slice(padded.length - exp);
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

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

  if (allowZero || isPaddleSupportedCurrency(displayCurrency)) {
    if (!allowZero) {
      const minCheck = assertMeetsPaddleMinimum(displayAmountMinor, displayCurrency);
      if (!minCheck.ok) throw new Error('BILLING_INVALID_PRICE');
    }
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

  const minCheck = assertMeetsPaddleMinimum(paymentAmountMinor, normalizedTarget);
  if (!minCheck.ok) {
    throw new Error('BILLING_INVALID_PRICE');
  }

  const payment = { currency: normalizedTarget, amountMinor: paymentAmountMinor };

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
    currencyConverted: true,
    fx: verifiedFx
  };
}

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

  if (taxMode === 'external') {
    const paySubtotal = BigInt(paymentTotals.subtotalMinor);
    const displaySubtotal = BigInt(display.amountMinor);
    const payTax = BigInt(paymentTotals.taxMinor);
    const displayTax = paySubtotal > 0n
      ? Number(divRoundHalfAwayFromZero(displaySubtotal * payTax, paySubtotal))
      : 0;
    return {
      currency: display.currency,
      subtotalMinor: display.amountMinor,
      taxMinor: displayTax,
      totalMinor: display.amountMinor + displayTax
    };
  }

  const payTotal = BigInt(paymentTotals.totalMinor);
  if (payTotal <= 0n) {
    return {
      currency: display.currency,
      subtotalMinor: display.amountMinor,
      taxMinor: 0,
      totalMinor: display.amountMinor
    };
  }

  const displayTotal = BigInt(display.amountMinor);
  const displaySubtotal = Number(divRoundHalfAwayFromZero(displayTotal * BigInt(paymentTotals.subtotalMinor), payTotal));
  const displayTax = display.amountMinor - displaySubtotal;

  return {
    currency: display.currency,
    subtotalMinor: displaySubtotal,
    taxMinor: displayTax,
    totalMinor: display.amountMinor
  };
}
