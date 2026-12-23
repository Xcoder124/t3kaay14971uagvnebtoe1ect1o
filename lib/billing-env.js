// E-Boto Billing Environment & Policy Configuration (PAY-ENG-FINAL-001)
// Single validated source of truth for environment isolation, collection namespaces,
// API origins, webhook retention, and owner-controlled commercial policy flags.

export const ALLOWED_ENVIRONMENTS = Object.freeze(['sandbox', 'live']);
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300; // 5 min to tolerate Paddle retry skew; configurable per env
export const DEFAULT_RAW_PAYLOAD_RETENTION_DAYS = 14;
export const DEFAULT_QUOTE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_CHECKOUT_RECOVERY_RELEASE_MS = 10 * 60 * 1000; // 10 minutes after complete empty scan
export const DEFAULT_MAX_WEBHOOK_BYTES = 512_000;
export const DEFAULT_MAX_INBOX_RETRIES = 8;
export const DEFAULT_PENDING_REFUND_ESCALATION_DAYS = 7;

/**
 * Validates the billing environment tuple strictly.
 * Fails closed on any cross-environment credential, URL, client-token, or namespace mismatch.
 * Live mode requires explicit opt-in via BILLING_LIVE_ENABLED="true".
 */
export function validateEnvironmentTuple(env = {}) {
  const errors = [];
  const rawMode = String(env.PADDLE_ENVIRONMENT || 'sandbox').trim().toLowerCase();
  const mode = rawMode === 'production' ? 'live' : rawMode;
  if (!ALLOWED_ENVIRONMENTS.includes(mode)) {
    return { ok: false, errors: ['INVALID_PADDLE_ENVIRONMENT'] };
  }

  if (mode === 'live' && String(env.BILLING_LIVE_ENABLED || '').toLowerCase() !== 'true') {
    errors.push('LIVE_PAYMENTS_NOT_ACTIVATED');
  }

  const expectedApiBase = mode === 'sandbox'
    ? 'https://sandbox-api.paddle.com'
    : 'https://api.paddle.com';
  const configuredBase = String(env.PADDLE_API_BASE_URL || expectedApiBase).trim().replace(/\/+$/, '');
  if (configuredBase !== expectedApiBase) {
    errors.push('API_BASE_URL_ENV_MISMATCH');
  }

  const apiKey = String(
    mode === 'sandbox'
      ? (env.PADDLE_SANDBOX_API_KEY || env.PADDLE_API_KEY || '')
      : (env.PADDLE_LIVE_API_KEY || env.PADDLE_API_KEY || '')
  ).trim();
  const webhookSecret = String(
    mode === 'sandbox'
      ? (env.PADDLE_SANDBOX_WEBHOOK_SECRET || env.PADDLE_WEBHOOK_SECRET || '')
      : (env.PADDLE_LIVE_WEBHOOK_SECRET || env.PADDLE_WEBHOOK_SECRET || '')
  ).trim();
  const clientToken = String(
    mode === 'sandbox'
      ? (env.PADDLE_SANDBOX_CLIENT_TOKEN || env.PADDLE_CLIENT_TOKEN || '')
      : (env.PADDLE_LIVE_CLIENT_TOKEN || env.PADDLE_CLIENT_TOKEN || '')
  ).trim();

  if (!apiKey) {
    errors.push('MISSING_API_KEY');
  } else {
    // Reject obvious cross-environment key tokens when using Paddle's standard key format.
    if (mode === 'sandbox' && (apiKey.includes('live_') || apiKey.startsWith('pdl_live_'))) {
      errors.push('API_KEY_ENV_MISMATCH');
    }
    if (mode === 'live' && (apiKey.includes('sdbx_') || apiKey.startsWith('pdl_sdbx_'))) {
      errors.push('API_KEY_ENV_MISMATCH');
    }
    if (mode === 'live' && (!apiKey.startsWith('pdl_') || !apiKey.includes('live_'))) {
      errors.push('API_KEY_ENV_MISMATCH');
    }
  }

  if (clientToken) {
    const expectedPrefix = mode === 'sandbox' ? 'test_' : 'live_';
    if (!clientToken.startsWith(expectedPrefix)) {
      errors.push('CLIENT_TOKEN_ENV_MISMATCH');
    }
  }

  if (!webhookSecret) {
    errors.push('MISSING_WEBHOOK_SECRET');
  }

  const defaultPrefix = mode === 'sandbox' ? 'billing_sandbox' : 'billing_live';
  const namespace = String(env.BILLING_COLLECTION_PREFIX || defaultPrefix).trim();
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(namespace)) {
    errors.push('INVALID_COLLECTION_PREFIX');
  }
  if (mode === 'sandbox' && namespace.includes('live')) {
    errors.push('FIRESTORE_NAMESPACE_ENV_MISMATCH');
  }
  if (mode === 'live' && namespace.includes('sandbox')) {
    errors.push('FIRESTORE_NAMESPACE_ENV_MISMATCH');
  }

  const allowedDiscounts = parseAllowedDiscountIds(env.BILLING_ALLOWED_DISCOUNT_IDS);
  const enforcementMode = parseEnforcementMode(env.BILLING_ENFORCEMENT_MODE);
  const rawTolerance = Number(env.PADDLE_WEBHOOK_TOLERANCE_SEC);
  const webhookToleranceSec = Number.isInteger(rawTolerance) && rawTolerance >= 5 && rawTolerance <= 900
    ? rawTolerance
    : DEFAULT_WEBHOOK_TOLERANCE_SEC;

  const rawRetentionDays = Number(env.BILLING_RAW_PAYLOAD_RETENTION_DAYS);
  const rawPayloadRetentionDays = Number.isInteger(rawRetentionDays) && rawRetentionDays >= 1 && rawRetentionDays <= 90
    ? rawRetentionDays
    : DEFAULT_RAW_PAYLOAD_RETENTION_DAYS;

  const rawPartialBps = env.PARTIAL_REFUND_REVOKE_THRESHOLD_BPS;
  const partialRefundRevokeBps = rawPartialBps !== undefined && rawPartialBps !== null && String(rawPartialBps).trim() !== ''
    ? Number(rawPartialBps)
    : null;
  if (partialRefundRevokeBps !== null && (!Number.isInteger(partialRefundRevokeBps) || partialRefundRevokeBps < 1 || partialRefundRevokeBps > 10000)) {
    errors.push('INVALID_PARTIAL_REFUND_THRESHOLD');
  }

  return {
    ok: errors.length === 0,
    environment: mode,
    isSandbox: mode === 'sandbox',
    isLive: mode === 'live',
    apiBaseUrl: expectedApiBase,
    apiKey,
    webhookSecret,
    clientToken,
    collectionPrefix: namespace,
    entitlementActiveState: mode === 'sandbox' ? 'sandbox_paid' : 'active',
    checkoutSuspended: String(env.BILLING_CHECKOUT_SUSPENDED || '').toLowerCase() === 'true',
    allowedDiscountIds: allowedDiscounts,
    allowAutoRefund: String(env.BILLING_AUTO_REFUND_ENABLED || '').toLowerCase() === 'true',
    allowCountryOverride: mode === 'sandbox' && String(env.BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE || 'true').toLowerCase() === 'true',
    enforcementMode, // 'off' | 'audit' | 'enforce'
    webhookToleranceSec,
    rawPayloadRetentionDays,
    rawPayloadRetentionMs: rawPayloadRetentionDays * 86_400_000,
    quoteTtlMs: DEFAULT_QUOTE_TTL_MS,
    recoveryReleaseMs: DEFAULT_CHECKOUT_RECOVERY_RELEASE_MS,
    partialRefundRevokeBps, // Owner-controlled; null means partial refunds require explicit review
    maxInboxRetries: DEFAULT_MAX_INBOX_RETRIES,
    pendingRefundEscalationMs: DEFAULT_PENDING_REFUND_ESCALATION_DAYS * 86_400_000,
    errors,
  };
}

export function parseAllowedDiscountIds(raw) {
  if (!raw) return Object.freeze([]);
  if (Array.isArray(raw)) {
    return Object.freeze(raw.map((s) => String(s || '').trim()).filter((s) => /^dsc_[a-z0-9]{26}$/.test(s)));
  }
  const str = String(raw).trim();
  if (!str) return Object.freeze([]);
  return Object.freeze(str.split(',').map((s) => s.trim()).filter((s) => /^dsc_[a-z0-9]{26}$/.test(s)));
}

export function parseEnforcementMode(raw) {
  const m = String(raw || 'audit').trim().toLowerCase();
  if (m === 'off' || m === 'audit' || m === 'enforce') return m;
  return 'audit';
}

export function billingCol(prefix, name) {
  return `${prefix}_${name}`;
}
