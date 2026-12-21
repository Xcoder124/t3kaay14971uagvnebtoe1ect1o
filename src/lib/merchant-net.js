// PAY-005: Conservative sandbox quote gross-up. Paddle is the merchant of record.
// The public 5% + USD 0.50 Checkout tariff is an estimate, not a guaranteed payout.
// Tax rates come from a Paddle preview for the buyer's country; NEVER assume global 12%.
// No real-money operation is permitted by this module.
export const PADDLE_CHECKOUT_RATE_BPS = 500;
export const PADDLE_FIXED_FEE_USD = 0.50;

function validAmount(v, allowZero = false) {
  if (!Number.isSafeInteger(v) || (allowZero ? v < 0 : v <= 0)) {
    throw Error('BILLING_FEE_ESTIMATE_INVALID');
  }
  return v;
}

export function fixedFeeInMinorUnits(currencyFractionDigits, usdToPaymentRate) {
  if (!Number.isInteger(currencyFractionDigits) || currencyFractionDigits < 0 || currencyFractionDigits > 3 ||
      !Number.isFinite(usdToPaymentRate) || usdToPaymentRate <= 0) {
    throw Error('BILLING_FEE_FX_UNAVAILABLE');
  }
  // Round upward to avoid underestimating the USD-denominated fixed fee.
  const amount = Math.ceil(PADDLE_FIXED_FEE_USD * usdToPaymentRate * 10 ** currencyFractionDigits);
  return validAmount(amount);
}

function parseTotals(totals) {
  if (!totals || typeof totals !== 'object') throw Error('BILLING_FEE_ESTIMATE_INVALID');
  const subtotalMinor = validAmount(totals.subtotalMinor);
  const taxMinor = validAmount(totals.taxMinor, true);
  const totalMinor = validAmount(totals.totalMinor);
  if (subtotalMinor + taxMinor !== totalMinor) throw Error('BILLING_FEE_ESTIMATE_INVALID');
  return { subtotalMinor, taxMinor, totalMinor };
}

export function estimatedNetRevenue(totals, fixedFeeMinor) {
  const t = parseTotals(totals);
  validAmount(fixedFeeMinor, true);
  const percentFeeMinor = Math.ceil(t.totalMinor * PADDLE_CHECKOUT_RATE_BPS / 10000);
  const paddleFeeMinor = percentFeeMinor + fixedFeeMinor;
  return {
    estimatedNetMinor: t.subtotalMinor - paddleFeeMinor,
    estimatedPaddleFeeMinor: paddleFeeMinor,
    percentFeeMinor,
    fixedFeeMinor
  };
}

export function requiredGrossSubtotal(targetNetMinor, totals, fixedFeeMinor) {
  validAmount(targetNetMinor);
  validAmount(fixedFeeMinor, true);
  const t = parseTotals(totals);
  // The preview tax/subtotal ratio is an estimate. Re-preview and verify the
  // proposed amount, because Paddle may round tax differently at the new price.
  const effectiveTaxFactor = t.totalMinor / t.subtotalMinor;
  const retainedShare = 1 - PADDLE_CHECKOUT_RATE_BPS / 10000 * effectiveTaxFactor;
  if (!Number.isFinite(retainedShare) || retainedShare <= 0) {
    throw Error('BILLING_FEE_ESTIMATE_INVALID');
  }
  const proposed = Math.max(targetNetMinor, Math.ceil((targetNetMinor + fixedFeeMinor) / retainedShare));
  return validAmount(proposed);
}
