// E-Boto Hardened Billing Service (PAY-ENG-FINAL-001)
// Orchestrates:
//   - Server-authoritative quotes (15m TTL, edge country, immutable pricing snapshots)
//   - Idempotent Purchase Intents & cross-device order discovery (indexed by uid)
//   - Recoverable checkout creation with single-flight lease & definite-vs-ambiguous error handling
//   - Durable inbox-first webhook ingress (zero Paddle API call before HTTP 200 ACK)
//   - Version-aware deterministic projection (immune to stale/out-of-order events)
//   - Canonical transaction binding & quarantine of unexpected transactions
//   - Authoritative billing-country review resolution
//   - Immutable multi-currency ledger & single canonical entitlement per order
//   - Opaque custom_data minimization (no UID or institutionId sent to Paddle)

import {
  billingCol,
  DEFAULT_QUOTE_TTL_MS,
  validateEnvironmentTuple,
} from './billing-env.js';
import { loadCommercialPolicy } from './billing-policy.js';
import {
  buildLedgerEntry,
  completedMatches,
  extractSettledTotals,
  publicOrder,
  redactPiiDeep,
  sha256Hex,
  verifyPaddleSignatureDetailed,
} from './billing-core.js';
import {
  ACCESS_STATES,
  ORDER_STATES,
  PAYMENT_STATES,
  REVIEW_STATES,
  projectPurchaseState,
  shouldApplyProjection,
} from './payment-state.js';
import {
  assertMeetsPaddleMinimum,
  isPaddleSupportedCurrency,
} from './payment-currency.js';
import {
  bindEntitlementAtomic,
  reserveVoterCapacityAtomic,
  signEntitlement,
} from './entitlement-guard.js';
import {
  buildFulfilledLicenseRecord,
  getAccountLicense,
  isLicenseOwnedBy,
  listAccountLicenses,
} from './license-fulfillment.js';
import {
  buildAdaptiveLicenseQuote,
  buildCapacityExtensionQuote,
  getAdaptiveCapacityConfig,
} from './adaptive-pricing.js';
import {
  buildCapacityExtensionRecord,
  evaluateLicenseExtensionEligibility,
  getBaseCapacity,
  getEffectiveCapacity,
  recomputeEffectiveCapacity,
  toPublicExtensionView,
} from './capacity-extension.js';
import { applyExtension, releaseReservation, reserveExtension } from './capacity-ledger.js';
import {
  buildPricingSnapshot,
  PRICING_ALGORITHM_VERSION,
  validatePricingSnapshot,
} from './pricing-snapshot.js';
import { loadPricingInputsForCountry } from './regional-pricing.js';

// HS-ACL-001-HF02: Per-isolate single-flight coalescing for authoritative snapshot generation.
const inflightSnapshotGenerations = new Map();

export const HANDLED_WEBHOOK_EVENTS = Object.freeze(new Set([
  'transaction.created',
  'transaction.updated',
  'transaction.billed',
  'transaction.paid',
  'transaction.completed',
  'transaction.canceled',
  'transaction.past_due',
  'adjustment.created',
  'adjustment.updated',
]));

export async function computePurchaseIntentId({ uid, institutionId, tier, clientNonce }) {
  const input = [
    String(uid || '').trim(),
    String(institutionId || 'personal').trim(),
    String(tier),
    String(clientNonce || '').trim(),
  ].join(':');
  const hex = await sha256Hex(input);
  return 'pi_' + hex.slice(0, 32);
}

export async function computeExtensionIntentId({ uid, institutionId, licenseId, additionalCapacity, clientNonce }) {
  const input = [
    'ext',
    String(uid || '').trim(),
    String(institutionId || 'personal').trim(),
    String(licenseId || '').trim(),
    String(additionalCapacity),
    String(clientNonce || '').trim(),
  ].join(':');
  const hex = await sha256Hex(input);
  return 'ext_' + hex.slice(0, 30);
}

/**
 * Strips raw customer PII before returning an allowlisted DTO for order listing/status.
 */
function toSafeOrderView(order) {
  if (!order) return null;
  const base = publicOrder({
    ...order,
    id: order.orderId || order.id,
    plan: order.plan || {
      id: order.tier,
      code: order.planKey || String(order.tier),
      name: order.planKey || String(order.tier),
      maxVoters: order.maxRegisteredVoters,
    },
    price: order.price || {
      currency: order.paymentCurrency,
      amountMinor: Number(order.paymentAmountMinor),
      displayCurrency: order.displayCurrency,
      displayAmountMinor: Number(order.displayAmountMinor),
      paymentCurrency: order.paymentCurrency,
      paymentAmountMinor: Number(order.paymentAmountMinor),
      country: order.countryCode,
      version: order.algorithmVersion || null,
    },
    status: order.status || String(order.orderStatus || 'created').toLowerCase(),
  });
  return {
    ...base,
    purchaseIntentId: order.purchaseIntentId || order.orderId || order.id,
    orderStatus: order.orderStatus || null,
    financial: order.financial || null,
    quoteExpiresAtMs: order.quoteExpiresAtMs || null,
  };
}

export function createBillingService({
  store,
  provider,
  queue = null,
  env,
  clock = () => Date.now(),
  logger = () => {},
  resolveCountryPrice = null, // Optional: async ({ countryCode, tier, order }) => { paymentCurrency, paymentAmountMinor }
  pricingInputLoader = loadPricingInputsForCountry,
  snapshotOrigin = null,
  onSnapshotEvent = null,
}) {
  const envCfg = validateEnvironmentTuple(env);
  if (!envCfg.ok) {
    throw new Error(`ENVIRONMENT_TUPLE_INVALID:${envCfg.errors.join(',')}`);
  }
  const prefix = envCfg.collectionPrefix;
  const col = (name) => billingCol(prefix, name);
  const policy = loadCommercialPolicy(env);
  const signingSecret = env.ENTITLEMENT_SIGNING_SECRET || null;

  /**
   * Creates or returns an idempotent Purchase Intent using a server-selected pricing snapshot.
   * Ignores any client-supplied price, currency, snapshotId override, or unauthorized institutionId.
   */
  async function createOrGetPurchaseIntent({
    authUser,
    tier,
    requestedCapacity = null,
    edgeCountry,
    requestedCountry = null,
    clientNonce,
    organizationName = null,
  }) {
    if (envCfg.checkoutSuspended) {
      return { status: 503, body: { error: 'BILLING_CHECKOUT_SUSPENDED', code: 'BILLING_CHECKOUT_SUSPENDED' } };
    }
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };

    const hasCustomCapacity = requestedCapacity !== null && requestedCapacity !== undefined && String(requestedCapacity).trim() !== '';
    let tierNum = Number(tier);
    if (!hasCustomCapacity && (!Number.isInteger(tierNum) || tierNum < 1 || tierNum > 4)) {
      return { status: 400, body: { error: 'INVALID_TIER' } };
    }

    // Server-authoritative country selection: edgeCountry wins in live; override allowed only in sandbox.
    const rawCountry = envCfg.allowCountryOverride && requestedCountry
      ? String(requestedCountry).trim().toUpperCase()
      : String(edgeCountry || 'PH').trim().toUpperCase();
    const countryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'PH';

    // Server-authoritative institution ownership (never trust arbitrary client institutionId)
    const institutionId = authUser.institutionId || authUser.uid;
    const nowMs = clock();

    // Load or automatically bootstrap an authoritative server-selected snapshot for countryCode.
    const snapRes = await resolveActiveSnapshotForCountry({ edgeCountry, requestedCountry });
    if (!snapRes.ok) {
      return { status: snapRes.status, body: { error: snapRes.error } };
    }
    const snapshot = snapRes.snapshot;

    let plan;
    let adaptiveQuote = null;
    let capacityType = 'fixed';
    let algorithmVersion = snapshot.algorithmVersion;
    if (hasCustomCapacity) {
      const aq = buildAdaptiveLicenseQuote({ capacity: Number(requestedCapacity), snapshot, nowMs });
      if (!aq.ok) {
        return { status: aq.status, body: { error: aq.error, message: aq.message } };
      }
      adaptiveQuote = aq.quote;
      tierNum = adaptiveQuote.tier;
      capacityType = adaptiveQuote.capacityType;
      algorithmVersion = adaptiveQuote.algorithmVersion;
      plan = {
        tier: adaptiveQuote.tier,
        key: adaptiveQuote.planKey,
        maxRegisteredVoters: adaptiveQuote.registeredVoterCapacity,
        displayCurrency: adaptiveQuote.displayCurrency,
        displayAmountMinor: adaptiveQuote.displayAmountMinor,
        paymentCurrency: adaptiveQuote.paymentCurrency,
        paymentAmountMinor: adaptiveQuote.paymentAmountMinor,
      };
    } else {
      plan = (snapshot.tiers || []).find((t) => t.tier === tierNum);
      if (!plan) return { status: 400, body: { error: 'PLAN_NOT_IN_SNAPSHOT' } };
    }

    const intentId = await computePurchaseIntentId({
      uid: authUser.uid,
      institutionId,
      tier: hasCustomCapacity ? `cap_${plan.maxRegisteredVoters}` : tierNum,
      clientNonce: clientNonce || 'default',
    });

    // Validate currency & provider minimum before creating the order
    if (!isPaddleSupportedCurrency(plan.paymentCurrency)) {
      return { status: 503, body: { error: 'BILLING_UNSUPPORTED_PAYMENT_CURRENCY' } };
    }
    const minCheck = assertMeetsPaddleMinimum(plan.paymentAmountMinor, plan.paymentCurrency);
    if (!minCheck.ok) {
      return { status: 503, body: { error: 'BILLING_INVALID_PRICE' } };
    }

    const result = await store.runTransaction(async (tx) => {
      const existing = await tx.get(col('orders'), intentId);
      if (existing) {
        return { created: false, order: existing };
      }

      const nowIso = new Date(nowMs).toISOString();
      const quoteExpiresAtMs = nowMs + DEFAULT_QUOTE_TTL_MS;
      const order = {
        id: intentId,
        orderId: intentId,
        purchaseIntentId: intentId,
        uid: authUser.uid,
        institutionId: String(institutionId),
        organizationName: organizationName ? String(organizationName).trim().slice(0, 140) : null,
        environment: envCfg.environment,
        orderType: 'initial_license',
        capacityType,
        baseCapacity: plan.maxRegisteredVoters,
        tier: tierNum,
        planKey: plan.key,
        maxRegisteredVoters: plan.maxRegisteredVoters,
        plan: {
          id: tierNum,
          code: plan.key,
          name: plan.key.charAt(0).toUpperCase() + plan.key.slice(1),
          maxVoters: plan.maxRegisteredVoters,
          maxRegisteredVoters: plan.maxRegisteredVoters,
        },
        snapshotId: snapshot.snapshotId,
        algorithmVersion,
        countryCode: snapshot.countryCode,
        displayCurrency: plan.displayCurrency,
        displayAmountMinor: String(plan.displayAmountMinor),
        paymentCurrency: plan.paymentCurrency,
        paymentAmountMinor: String(plan.paymentAmountMinor),
        quoteExpiresAtMs,
        expiresAt: new Date(quoteExpiresAtMs).toISOString(),
        paddleTransactionId: null,
        transactionId: null,
        capturedTransactionIds: [],
        orderStatus: ORDER_STATES.CREATED,
        status: 'created',
        P_o: PAYMENT_STATES.UNPAID,
        A_o: ACCESS_STATES.NOT_ISSUED,
        B_o: 'UNBOUND',
        D_o: 'NONE',
        R_o: REVIEW_STATES.NONE,
        lastProviderTxUpdatedAtMs: 0,
        lastAdjustmentUpdatedAtMs: 0,
        lastAdjustmentCount: 0,
        projectionVersion: 0,
        checkoutLeaseUntilMs: null,
        checkoutPendingSinceMs: null,
        checkoutAttempts: 0,
        checkoutNeverAttempted: true,
        recoveryEligible: false,
        recoveryAttempts: 0,
        nextRecoveryAtMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await tx.set(col('orders'), intentId, order);
      return { created: true, order };
    });

    return {
      status: result.created ? 201 : 200,
      body: { order: toSafeOrderView(result.order), idempotentReplay: !result.created },
    };
  }

  /**
   * Indexed cross-device order discovery (no full-collection scan).
   */
  async function listUserOrders({ authUser, limit = 25 }) {
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 25));
    const orders = await store.queryIndexed(col('orders'), {
      where: [['uid', '==', authUser.uid]],
      orderBy: [['createdAtMs', 'DESCENDING']],
      limit: safeLimit,
    });
    return { status: 200, body: { orders: orders.filter(order =>
      (!order.institutionId || order.institutionId === (authUser.institutionId || authUser.uid)) &&
      (order.environment || 'sandbox') === envCfg.environment
    ).map(toSafeOrderView) } };
  }

  /**
   * Initiates a Paddle transaction with single-flight lease, 15m quote-expiry enforcement,
   * live eligibility check on reused transaction IDs, and definite-vs-ambiguous error handling.
   */
  async function initiateCheckout({ authUser, orderId, leaseDurationMs = 30_000 }) {
    if (envCfg.checkoutSuspended) {
      return { status: 503, body: { error: 'BILLING_CHECKOUT_SUSPENDED' } };
    }
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const nowMs = clock();

    const leaseResult = await store.runTransaction(async (tx) => {
      const order = await tx.get(col('orders'), orderId);
      if (!order) return { error: 'NOT_FOUND', status: 404 };
      if (order.uid !== authUser.uid) return { error: 'FORBIDDEN', status: 403 };
      if (order.P_o === PAYMENT_STATES.PAID || order.status === 'paid') {
        return { error: 'BILLING_ALREADY_PAID', status: 409, order };
      }
      if (order.paddleTransactionId) {
        return { checkExisting: true, order };
      }
      if (order.R_o === REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED) {
        return { error: 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED', status: 409, order };
      }
      if (order.quoteExpiresAtMs && nowMs > Number(order.quoteExpiresAtMs)) {
        order.orderStatus = ORDER_STATES.EXPIRED;
        order.status = 'expired';
        order.updatedAtMs = nowMs;
        order.updatedAt = new Date(nowMs).toISOString();
        await tx.set(col('orders'), orderId, order);
        return { error: 'BILLING_QUOTE_EXPIRED', status: 409, order };
      }
      if (order.checkoutLeaseUntilMs && Number(order.checkoutLeaseUntilMs) > nowMs) {
        return { error: 'CHECKOUT_ALREADY_IN_PROGRESS', status: 409, order };
      }
      order.checkoutLeaseUntilMs = nowMs + leaseDurationMs;
      order.checkoutPendingSinceMs = nowMs;
      order.orderStatus = ORDER_STATES.CHECKOUT_PENDING;
      order.status = 'checkout_pending';
      order.updatedAtMs = nowMs;
      order.updatedAt = new Date(nowMs).toISOString();
      await tx.set(col('orders'), orderId, order);
      return { acquired: true, order };
    });

    if (leaseResult.error) {
      return {
        status: leaseResult.status,
        body: { error: leaseResult.error, ...(leaseResult.order ? { order: toSafeOrderView(leaseResult.order) } : {}) },
      };
    }

    // Verify stored transaction ID eligibility before returning it as an open checkout
    if (leaseResult.checkExisting) {
      const existingOrder = leaseResult.order;
      const txId = existingOrder.paddleTransactionId;
      try {
        const liveTx = await provider.getTransaction(txId);
        const st = String(liveTx?.status || '').toLowerCase();
        if (st === 'completed' || st === 'paid') {
          return { status: 409, body: { error: 'BILLING_ALREADY_PAID', order: toSafeOrderView(existingOrder) } };
        }
        if (st === 'canceled') {
          return { status: 409, body: { error: 'CHECKOUT_CANCELED', order: toSafeOrderView(existingOrder) } };
        }
        if (existingOrder.quoteExpiresAtMs && nowMs > Number(existingOrder.quoteExpiresAtMs)) {
          return { status: 409, body: { error: 'BILLING_QUOTE_EXPIRED', order: toSafeOrderView(existingOrder) } };
        }
        return {
          status: 200,
          body: { order: toSafeOrderView(existingOrder), paddleTransactionId: txId, transactionId: txId },
        };
      } catch {
        return {
          status: 503,
          body: { error: 'PROVIDER_STATUS_UNAVAILABLE', message: 'Unable to verify checkout eligibility right now.' },
        };
      }
    }

    const order = leaseResult.order;
    const minCheck = assertMeetsPaddleMinimum(order.paymentAmountMinor, order.paymentCurrency);
    if (!minCheck.ok) {
      await store.runTransaction(async (tx) => {
        const fresh = await tx.get(col('orders'), orderId);
        if (fresh && !fresh.paddleTransactionId) {
          fresh.checkoutLeaseUntilMs = null;
          fresh.orderStatus = ORDER_STATES.CREATED;
          fresh.status = 'created';
          await tx.set(col('orders'), orderId, fresh);
        }
      });
      return { status: 503, body: { error: 'BILLING_INVALID_PRICE' } };
    }

    try {
      // Data minimization: send ONLY opaque orderId + environment in custom_data (no UID/institutionId)
      const remoteTx = await provider.createTransaction({
        orderId: order.orderId,
        purchaseIntentId: order.purchaseIntentId,
        currency: order.paymentCurrency,
        amountMinor: order.paymentAmountMinor,
        countryCode: order.countryCode,
        productId: order.productId || null,
        planName: order.plan?.name || order.planKey,
        customData: {
          orderId: order.orderId,
          environment: envCfg.environment,
        },
      });

      await store.runTransaction(async (tx) => {
        const fresh = await tx.get(col('orders'), orderId);
        if (!fresh) return;
        fresh.paddleTransactionId = remoteTx.id;
        fresh.transactionId = remoteTx.id;
        fresh.checkoutLeaseUntilMs = null;
        fresh.checkoutPendingSinceMs = null;
        fresh.orderStatus = ORDER_STATES.CHECKOUT_READY;
        fresh.status = 'checkout_ready';
        fresh.R_o = REVIEW_STATES.NONE;
        fresh.updatedAtMs = clock();
        fresh.updatedAt = new Date(fresh.updatedAtMs).toISOString();
        await tx.set(col('orders'), orderId, fresh);
      });

      return { status: 200, body: { orderId, paddleTransactionId: remoteTx.id, transactionId: remoteTx.id } };
    } catch (err) {
      const definite = err?.isDefiniteRejection === true
        || (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429);

      logger('warn', 'checkout_creation_failed', redactPiiDeep({
        orderId,
        definite,
        status: err?.status || null,
        reason: err?.message,
      }));

      await store.runTransaction(async (tx) => {
        const fresh = await tx.get(col('orders'), orderId);
        if (!fresh || fresh.paddleTransactionId) return;
        fresh.checkoutLeaseUntilMs = null;
        if (definite) {
          // Definite provider rejection (e.g. 400/422): safe to release order immediately
          fresh.R_o = REVIEW_STATES.NONE;
          fresh.orderStatus = ORDER_STATES.CREATED;
          fresh.status = 'created';
          fresh.checkoutPendingSinceMs = null;
        } else {
          // Ambiguous timeout/network error: lock for reconciliation, NEVER blindly retry
          fresh.R_o = REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED;
          fresh.orderStatus = ORDER_STATES.CHECKOUT_PENDING;
          fresh.status = 'checkout_pending';
        }
        fresh.updatedAtMs = clock();
        fresh.updatedAt = new Date(fresh.updatedAtMs).toISOString();
        await tx.set(col('orders'), orderId, fresh);
      });

      if (definite) {
        return { status: 502, body: { error: 'CHECKOUT_REJECTED_BY_PROVIDER' } };
      }
      return {
        status: 409,
        body: {
          error: 'BILLING_CHECKOUT_RECONCILIATION_REQUIRED',
          message: 'We are verifying whether your checkout session was created. Do not retry payment yet.',
        },
      };
    }
  }

  /**
   * Durable Inbox-First Webhook Ingress.
   * ZERO Paddle API calls before HTTP 200 ACK.
   * Returns bare generic 401 on invalid signature (never leaks failure reason externally).
   */
  async function handleWebhookIngress({ rawBody, signatureHeader, toleranceSec = envCfg.webhookToleranceSec }) {
    const sig = await verifyPaddleSignatureDetailed({
      rawBody,
      signatureHeader,
      webhookSecret: envCfg.webhookSecret,
      nowMs: clock(),
      toleranceSec,
    });
    if (!sig.ok) {
      logger('warn', 'webhook_signature_rejected', { reason: sig.reason });
      return { status: 401, body: { error: 'UNAUTHORIZED' } };
    }

    let event;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: 'INVALID_JSON' } };
    }

    const eventId = String(event?.event_id || '').trim();
    const eventType = String(event?.event_type || '').trim();
    if (!eventId || !eventType) {
      return { status: 400, body: { error: 'MISSING_EVENT_METADATA' } };
    }

    const nowMs = clock();
    const payloadHash = await sha256Hex(rawBody);

    const inboxRecord = await store.runTransaction(async (tx) => {
      const existing = await tx.get(col('webhook_inbox'), eventId);
      if (existing) return { duplicate: true, record: existing };

      const rec = {
        eventId,
        eventType,
        occurredAt: String(event.occurred_at || new Date(nowMs).toISOString()),
        receivedAt: new Date(nowMs).toISOString(),
        receivedAtMs: nowMs,
        payloadHash,
        rawPayload: rawBody,
        rawPayloadExpiresAtMs: nowMs + envCfg.rawPayloadRetentionMs,
        status: HANDLED_WEBHOOK_EVENTS.has(eventType) ? 'PENDING' : 'IGNORED',
        attempts: 0,
        nextRetryAtMs: nowMs,
        leaseUntilMs: null,
        lastError: null,
      };
      await tx.set(col('webhook_inbox'), eventId, rec);
      return { duplicate: false, record: rec };
    });

    if (!inboxRecord.duplicate && inboxRecord.record.status === 'PENDING' && queue) {
      try {
        await queue.send({ eventId, eventType, environment: envCfg.environment });
      } catch (err) {
        logger('warn', 'webhook_queue_enqueue_failed_will_recover', redactPiiDeep({ eventId, reason: err?.message }));
      }
    }

    return {
      status: 200,
      body: { received: true, eventId, duplicate: inboxRecord.duplicate },
    };
  }

  /**
   * Async Durable Event Processor:
   *   - Fetches authoritative transaction (with address) & full adjustment history
   *   - Quarantines non-canonical transactions referencing the order's custom_data
   *   - Enforces version-aware monotonic projection (stale events never clobber refunds/chargebacks)
   *   - Resolves billing-country mismatches strictly (missing country -> PAYMENT_REVIEW)
   *   - Writes immutable ledger entries & single canonical entitlement
   */
  async function processInboxEvent(eventId, leaseCtx = null) {
    const inbox = await store.get(col('webhook_inbox'), eventId);
    if (!inbox || inbox.status === 'PROCESSED' || inbox.status === 'IGNORED') {
      return { skipped: true, status: inbox?.status ?? 'NOT_FOUND' };
    }
    if (!inbox.rawPayload) {
      return { ok: false, terminal: true, reason: 'RAW_PAYLOAD_MISSING' };
    }

    const event = JSON.parse(inbox.rawPayload);
    const data = event.data || {};
    const txId = event.event_type.startsWith('adjustment.')
      ? String(data.transaction_id || '').trim()
      : String(data.id || '').trim();

    if (!txId) {
      return { ok: false, terminal: true, reason: 'MISSING_TX_ID' };
    }

    const providerTx = await provider.getTransaction(txId, { includeAddress: true });
    const adjustments = await provider.listAdjustments(txId);
    return projectCanonical({ eventId, leaseCtx, event, txId, providerTx, adjustments });
  }

  // Status reconciliation and inbox processing must use the same financial,
  // ledger and signed entitlement transaction. Only inbox work owns a lease.
  async function reconcileOrder(orderId, txId, providerTx, adjustments) {
    if (providerTx?.id !== txId || providerTx?.custom_data?.orderId !== orderId) {
      throw new Error('BILLING_ORDER_MISMATCH');
    }
    return projectCanonical({ eventId: null, event: {}, txId, providerTx, adjustments });
  }

  async function projectCanonical({ eventId, leaseCtx, event, txId, providerTx, adjustments }) {
    if (!Array.isArray(adjustments) || providerTx?.id !== txId) throw new Error('BILLING_PROVIDER_INVALID');
    const customData = providerTx?.custom_data || {};

    // Environment isolation check
    const txEnv = String(customData.environment || customData.eboto_environment || '').toLowerCase();
    if (txEnv && txEnv !== envCfg.environment) {
      return { ok: false, terminal: true, reason: 'ENV_MISMATCH' };
    }

    const orderId = String(customData.orderId || customData.purchaseIntentId || customData.eboto_order_id || '').trim();
    if (!orderId) {
      return { ok: false, terminal: true, reason: 'MISSING_ORDER_ID' };
    }

    const nowMs = clock();
    const incomingTxUpdatedAtMs = Date.parse(String(providerTx.updated_at || event.occurred_at || '')) || 0;

    return store.runTransaction(async (tx) => {
      const freshInbox = eventId ? await tx.get(col('webhook_inbox'), eventId) : null;
      if (eventId && (!freshInbox || freshInbox.status === 'PROCESSED' || freshInbox.status === 'IGNORED')) {
        return { skipped: true, status: freshInbox?.status ?? 'NOT_FOUND' };
      }
      if (leaseCtx?.leaseId) {
        if (freshInbox.leaseId !== leaseCtx.leaseId || Number(freshInbox.fencingToken || 0) !== Number(leaseCtx.fencingToken)) {
          return { ok: false, fenced: true, reason: 'STALE_LEASE_FENCED' };
        }
      }
      const order = await tx.get(col('orders'), orderId);
      if (!order) {
        // Retryable so early webhooks arriving before order commit get retried with backoff & DLQ
        return { ok: false, terminal: false, reason: 'ORDER_NOT_FOUND' };
      }

      if (!eventId && order.transactionId !== txId) throw new Error('BILLING_ORDER_MISMATCH');
      // Recover the immutable terms on route-created RC7 orders as well.
      if (order.plan && order.price?.version) {
        order.tier ??= order.plan.id;
        order.maxRegisteredVoters ??= order.plan.maxVoters;
        order.countryCode ??= order.price.country;
        order.productId ??= order.price.productId;
        order.paymentCurrency ??= order.payment?.currency ?? order.price.paymentCurrency;
        order.paymentAmountMinor ??= order.payment?.amountMinor ?? order.price.paymentAmountMinor;
      }

      // STOP-SHIP #4: Canonical transaction binding check!
      // custom_data is untrusted; NEVER let a different transaction rewrite the canonical order.
      if (order.paddleTransactionId && order.paddleTransactionId !== txId) {
        const qId = `q_${orderId}_${txId}`;
        await tx.set(col('quarantined_transactions'), qId, {
          quarantineId: qId,
          orderId,
          canonicalTransactionId: order.paddleTransactionId,
          unexpectedTransactionId: txId,
          status: providerTx.status,
          currency: String(providerTx.currency_code || '').toUpperCase(),
          grandTotalMinor: String(providerTx.details?.totals?.grand_total ?? providerTx.details?.totals?.total ?? '0'),
          detectedAtMs: nowMs,
          sourceEventId: eventId,
        });
        if (String(providerTx.status).toLowerCase() === 'completed') {
          const capturedList = new Set(order.capturedTransactionIds || [order.paddleTransactionId]);
          capturedList.add(txId);
          order.capturedTransactionIds = Array.from(capturedList).sort();
          order.R_o = REVIEW_STATES.DUPLICATE_CAPTURE;
          order.updatedAtMs = nowMs;
          order.updatedAt = new Date(nowMs).toISOString();
          await tx.set(col('orders'), orderId, order);
        }
        await tx.set(col('webhook_inbox'), eventId, {
          ...freshInbox,
          status: 'PROCESSED',
          processedAt: new Date(nowMs).toISOString(),
          attempts: Number(freshInbox.attempts || 0) + 1,
          leaseId: null,
          leaseUntilMs: null,
          lastError: null,
          quarantinedTxId: txId,
        });
        return { ok: true, quarantined: true, orderId, txId };
      }

      const existingEnt = await tx.get(col('entitlements'), orderId);
      const txCurrency = String(providerTx.currency_code || order.paymentCurrency).toUpperCase();
      const txTotalMinor = String(providerTx.details?.totals?.grand_total ?? providerTx.details?.totals?.total ?? '0');
      const txCountry = String(providerTx.address?.country_code || providerTx.country_code || '').trim().toUpperCase();
      const isCompleted = String(providerTx.status || '').toLowerCase() === 'completed';

      // STOP-SHIP #5: Missing billing country NEVER passes silently on completed payment
      const countryMissing = isCompleted && !/^[A-Z]{2}$/.test(txCountry);
      let countryMismatch = isCompleted && /^[A-Z]{2}$/.test(txCountry) && Boolean(order.countryCode) && txCountry !== order.countryCode;

      // Auto-resolve country mismatch when authoritative country price is supplied and paid amount covers both
      if (countryMismatch && typeof resolveCountryPrice === 'function') {
        try {
          const countryReq = await resolveCountryPrice({ countryCode: txCountry, tier: order.tier, order });
          if (countryReq && countryReq.paymentCurrency === txCurrency
            && BigInt(txTotalMinor) >= BigInt(countryReq.paymentAmountMinor)
            && BigInt(txTotalMinor) >= BigInt(order.paymentAmountMinor)) {
            countryMismatch = false;
          }
        } catch {
          // Keep countryMismatch = true if authoritative verification fails
        }
      }

      // Verify price, product, origin & allowed discounts
      const item = Array.isArray(providerTx.items) && providerTx.items.length === 1 ? providerTx.items[0] : null;
      const productMismatch = Boolean(
        order.productId && item?.price?.product_id && item.price.product_id !== order.productId
      );
      const discountBlocked = Boolean(
        providerTx.discount_id && !envCfg.allowedDiscountIds.includes(providerTx.discount_id)
        && envCfg.isLive
      );
      const metadataMismatch = Boolean(
        productMismatch
        || (isCompleted && order.plan && order.price?.version && !completedMatches(providerTx, order, {
          requireBoundTxId: true,
          allowedDiscountIds: envCfg.isSandbox && providerTx.discount_id ? [providerTx.discount_id] : envCfg.allowedDiscountIds,
        }))
        || discountBlocked
        || (customData.uid && customData.uid !== order.uid)
        || (customData.tier && Number(customData.tier) !== order.tier)
      );

      // Tax-aware check: subtotal must cover quoted paymentAmountMinor (tax cannot hide underpayment)
      const subtotalStr = String(providerTx.details?.totals?.subtotal ?? txTotalMinor);
      const amountMismatch = isCompleted && (
        txCurrency !== order.paymentCurrency
        || !/^\d+$/.test(subtotalStr)
        || BigInt(subtotalStr) < BigInt(order.paymentAmountMinor)
      );

      const capturedList = new Set(order.capturedTransactionIds || []);
      if (isCompleted) capturedList.add(txId);
      const duplicateCaptureDetected = capturedList.size > 1;

      const projected = projectPurchaseState({
        txStatus: providerTx.status,
        grandTotalMinor: txTotalMinor,
        currency: txCurrency,
        adjustments,
        duplicateCaptureDetected,
        countryMismatch,
        countryMissing,
        amountMismatch,
        metadataMismatch,
        securityHold: Boolean(order.securityHold),
        checkoutReconciliationRequired: false,
        existingBinding: existingEnt?.boundElectionId ? { electionId: existingEnt.boundElectionId } : null,
        partialRefundRevokeBps: envCfg.partialRefundRevokeBps,
        nowMs,
        pendingEscalationMs: envCfg.pendingRefundEscalationMs,
      });

      // STOP-SHIP #3: Version-aware projection guard
      const versionCheck = shouldApplyProjection({
        existingOrder: order,
        incomingTxUpdatedAtMs,
        incomingAdjUpdatedAtMs: projected.adjustmentMeta.maxUpdatedAtMs,
        incomingAdjCount: projected.adjustmentMeta.adjustmentCount,
        incomingP_o: projected.P_o,
      });

      const nowIso = new Date(nowMs).toISOString();

      // Always record immutable financial facts to the ledger (idempotent keys)
      if (isCompleted) {
        const capEntryId = `cap_${txId}`;
        if (!(await tx.get(col('ledger'), capEntryId))) {
          await tx.set(col('ledger'), capEntryId, buildLedgerEntry({
            entryId: capEntryId,
            orderId,
            purchaseIntentId: order.purchaseIntentId || orderId,
            paddleTransactionId: txId,
            eventType: 'capture',
            currency: txCurrency,
            amountMinor: txTotalMinor,
            direction: 'credit',
            occurredAt: providerTx.updated_at || event.occurred_at || nowIso,
            environment: envCfg.environment,
            sourceEventId: eventId,
          }));
        }
      }
      for (const adj of adjustments || []) {
        if (String(adj?.status || '').toLowerCase() !== 'approved') continue;
        const adjId = String(adj.id);
        const ledgerId = `adj_${adjId}`;
        if (await tx.get(col('ledger'), ledgerId)) continue;
        const rawAmt = String(adj.totals?.total ?? adj.payout_totals?.total ?? '0');
        const absAmt = rawAmt.startsWith('-') ? rawAmt.slice(1) : rawAmt;
        const action = String(adj.action || '').toLowerCase();
        const isReversal = action === 'chargeback_reverse' || action === 'credit_reverse';
        await tx.set(col('ledger'), ledgerId, buildLedgerEntry({
          entryId: ledgerId,
          orderId,
          purchaseIntentId: order.purchaseIntentId || orderId,
          paddleTransactionId: txId,
          paddleAdjustmentId: adjId,
          eventType: action,
          currency: String(adj.currency_code || txCurrency).toUpperCase(),
          amountMinor: absAmt,
          direction: isReversal ? 'credit' : 'debit',
          occurredAt: adj.updated_at || event.occurred_at || nowIso,
          environment: envCfg.environment,
          sourceEventId: eventId,
        }));
      }

      if (versionCheck.apply) {
        order.paddleTransactionId = order.paddleTransactionId || txId;
        order.transactionId = order.paddleTransactionId;
        order.capturedTransactionIds = Array.from(capturedList).sort();
        order.orderStatus = projected.orderStatus;
        order.status = projected.P_o === PAYMENT_STATES.PAID || projected.P_o === PAYMENT_STATES.PARTIALLY_REFUNDED
          ? 'paid'
          : projected.P_o === PAYMENT_STATES.REFUNDED || projected.P_o === PAYMENT_STATES.CHARGEBACK
            ? 'refund_review'
            : String(projected.orderStatus).toLowerCase();
        order.P_o = projected.P_o;
        order.A_o = projected.A_o;
        order.B_o = projected.B_o;
        order.D_o = projected.D_o;
        order.R_o = projected.R_o;
        order.financial = projected.financial;
        if (isCompleted && order.plan) order.settledTotals = extractSettledTotals(providerTx);
        order.customerMessage = projected.customerMessage;
        order.lastProviderTxUpdatedAtMs = Math.max(Number(order.lastProviderTxUpdatedAtMs || 0), incomingTxUpdatedAtMs);
        order.lastAdjustmentUpdatedAtMs = Math.max(Number(order.lastAdjustmentUpdatedAtMs || 0), projected.adjustmentMeta.maxUpdatedAtMs);
        order.lastAdjustmentCount = Math.max(Number(order.lastAdjustmentCount || 0), projected.adjustmentMeta.adjustmentCount);
        order.projectionVersion = Number(order.projectionVersion || 0) + 1;
        order.updatedAtMs = nowMs;
        order.updatedAt = nowIso;
        if (order.orderType !== 'capacity_extension') await tx.set(col('orders'), orderId, order);
        if (order.orderType === 'capacity_extension') {
          await settleExtension(tx, { order, orderId, projected, providerTxId: txId, nowMs, nowIso });
        } else if (![PAYMENT_STATES.UNPAID, PAYMENT_STATES.PROCESSING, PAYMENT_STATES.CANCELED, PAYMENT_STATES.UNKNOWN].includes(projected.P_o)) {
          // Single canonical entitlement/license per initial license order: |Licenses(order)| <= 1
          const entitlement = buildFulfilledLicenseRecord({
            order,
            existingEnt,
            projected,
            providerTxId: txId,
            envCfg,
            nowMs,
            nowIso,
          });
          if (signingSecret) {
            entitlement.signature = await signEntitlement(entitlement, signingSecret, 'v1');
          }
          await tx.set(col('entitlements'), orderId, entitlement);
        }
      }

      if (eventId) await tx.set(col('webhook_inbox'), eventId, {
        ...freshInbox,
        status: 'PROCESSED',
        processedAt: nowIso,
        attempts: Number(freshInbox.attempts || 0) + 1,
        leaseId: null,
        leaseUntilMs: null,
        lastError: null,
        projectionSkippedReason: versionCheck.apply ? null : versionCheck.reason,
      });

      return {
        ok: true,
        orderId,
        projectionApplied: versionCheck.apply,
        projectionSkippedReason: versionCheck.apply ? null : versionCheck.reason,
        projected: versionCheck.apply ? projected : null,
      };
    });
  }

  // Reads first, then writes. Shared by webhook projection and recovery.
  async function settleExtension(tx, { order, orderId, projected, providerTxId, nowMs, nowIso }) {
    const licenseId = String(order.targetLicenseId || '');
    const license = licenseId ? await tx.get(col('entitlements'), licenseId) : null;
    const previous = licenseId ? await tx.get(col('capacity_extensions'), orderId) : null;
    let failure = null, record = null, change = null;
    if (!license) failure = 'PARENT_LICENSE_MISSING';
    else if (license.environment !== order.environment || license.uid !== order.uid) failure = 'PARENT_LICENSE_MISMATCH';
    else {
      try {
        record = buildCapacityExtensionRecord({ extensionOrder: order, parentEntitlement: license, existingExt: previous, projected, providerTxId, nowMs, nowIso });
        change = applyExtension(license, {
          base: getBaseCapacity(license), previous, next: record,
          status: record.eligibilityStatus, canceled: projected.P_o === PAYMENT_STATES.CANCELED,
        });
      } catch (err) {
        if (!err.code) throw err;
        failure = err.code;
      }
    }
    const status = record?.eligibilityStatus;
    // A pending projection over a settled record changes nothing.
    const stale = status === 'pending' && previous?.contribution;
    if (!stale) {
      order.fulfillmentStatus = failure ? 'REVIEW_REQUIRED'
        : status === 'eligible' ? 'FULFILLED'
        : status === 'pending' ? (projected.P_o === PAYMENT_STATES.CANCELED ? 'CANCELLED' : 'AWAITING_PAYMENT')
        : 'RESTRICTED';
      order.fulfillmentError = failure;
      order.recoveryEligible = order.fulfillmentStatus === 'REVIEW_REQUIRED';
      if (order.recoveryEligible && order.nextRecoveryAtMs == null) order.nextRecoveryAtMs = nowMs;
      if (!order.recoveryEligible) order.nextRecoveryAtMs = null;
    }
    await tx.set(col('orders'), orderId, order);
    if (failure || stale) return order.fulfillmentStatus;
    await tx.set(col('capacity_extensions'), record.extensionId, { ...record, contribution: change ? change.contribution : previous?.contribution || null });
    if (change) {
      const updated = { ...license, ...change.license, electionAllowance: 1, updatedAtMs: nowMs, updatedAt: nowIso };
      if (signingSecret) updated.signature = await signEntitlement(updated, signingSecret, 'v1');
      await tx.set(col('entitlements'), licenseId, updated);
    }
    return order.fulfillmentStatus;
  }

  // Re-settles from the stored financial state: no new provider event or payment needed.
  async function recoverCapacityExtension(orderId) {
    return store.runTransaction(async (tx) => {
      const order = await tx.get(col('orders'), orderId);
      if (!order || order.orderType !== 'capacity_extension' || order.environment !== envCfg.environment) return { ok: false };
      const nowMs = Date.now();
      const fulfillmentStatus = await settleExtension(tx, {
        order, orderId, projected: { P_o: order.P_o, A_o: order.A_o, R_o: order.R_o },
        providerTxId: order.paddleTransactionId, nowMs, nowIso: new Date(nowMs).toISOString(),
      });
      return { ok: true, fulfillmentStatus };
    });
  }

  async function bindEntitlementToElection({ authUser, entitlementId, electionId }) {
    return bindEntitlementAtomic({
      store,
      collectionPrefix: prefix,
      authUser,
      entitlementId,
      electionId,
      nowMs: clock(),
      signingSecret,
    });
  }

  async function registerVoterAtomic({ electionId, entitlementId, count = 1, idempotencyKey = null }) {
    return reserveVoterCapacityAtomic({
      store,
      collectionPrefix: prefix,
      electionId,
      entitlementId,
      count,
      idempotencyKey,
      nowMs: clock(),
    });
  }

  async function listUserLicenses({ authUser, limit = 25 }) {
    return listAccountLicenses({
      store,
      collectionPrefix: prefix,
      authUser,
      envLabel: envCfg.environment,
      limit,
    });
  }

  async function getUserLicense({ authUser, licenseId }) {
    return getAccountLicense({
      store,
      collectionPrefix: prefix,
      authUser,
      envLabel: envCfg.environment,
      licenseId,
    });
  }

  function emitSnapshotEvent(event, details = {}) {
    const payload = {
      event,
      environment: envCfg.environment,
      algorithmVersion: PRICING_ALGORITHM_VERSION,
      ...details,
    };
    try {
      if (typeof onSnapshotEvent === 'function') onSnapshotEvent(payload);
      else logger(payload);
    } catch {}
  }

  async function resolveActiveSnapshotForCountry({
    edgeCountry,
    requestedCountry = null,
    allowBootstrap = true,
    correlationId = null,
  }) {
    const startedMs = clock();
    const cid = correlationId || `${startedMs}-${Math.random().toString(36).slice(2, 10)}`;
    const rawCountry = envCfg.allowCountryOverride && requestedCountry
      ? String(requestedCountry).trim().toUpperCase()
      : String(edgeCountry || 'PH').trim().toUpperCase();
    const countryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : 'PH';
    const nowMs = clock();

    emitSnapshotEvent('SNAPSHOT_RESOLUTION_STARTED', { correlationId: cid, countryCode });

    let existing = null;
    try {
      const snapshots = await store.queryIndexed(col('pricing_snapshots'), {
        where: [['countryCode', '==', countryCode]],
        orderBy: [['publishedAtMs', 'DESCENDING']],
        limit: 1,
      });
      existing = snapshots[0] || null;
    } catch (err) {
      emitSnapshotEvent('SNAPSHOT_VALIDATION_FAILED', {
        correlationId: cid,
        countryCode,
        outcome: 'query_failed',
        failureCode: 'SNAPSHOT_QUERY_FAILED',
        durationMs: Math.max(0, clock() - startedMs),
      });
      return { ok: false, status: 503, error: 'SNAPSHOT_QUERY_FAILED' };
    }

    if (existing) {
      const check = validatePricingSnapshot(existing, {
        expectedCountry: countryCode,
        expectedEnvironment: envCfg.environment,
        expectedAlgorithmVersion: PRICING_ALGORITHM_VERSION,
        nowMs,
      });
      if (check.ok) {
        emitSnapshotEvent('SNAPSHOT_CACHE_HIT', {
          correlationId: cid,
          countryCode,
          currency: existing.displayCurrency,
          snapshotId: existing.snapshotId,
          outcome: 'reused',
          durationMs: Math.max(0, clock() - startedMs),
        });
        return { ok: true, snapshot: existing, countryCode, nowMs, reused: true };
      }
      if (check.error === 'SNAPSHOT_ENVIRONMENT_MISMATCH') {
        emitSnapshotEvent('SNAPSHOT_ENVIRONMENT_MISMATCH', {
          correlationId: cid,
          countryCode,
          snapshotId: existing.snapshotId || null,
          failureCode: check.error,
          durationMs: Math.max(0, clock() - startedMs),
        });
        return { ok: false, status: 503, error: check.error };
      }
      if (check.error === 'SNAPSHOT_MALFORMED') {
        emitSnapshotEvent('SNAPSHOT_VALIDATION_FAILED', {
          correlationId: cid,
          countryCode,
          snapshotId: existing.snapshotId || null,
          failureCode: check.error,
          durationMs: Math.max(0, clock() - startedMs),
        });
        return { ok: false, status: 503, error: check.error };
      }
      if (check.error === 'SNAPSHOT_EXPIRED') {
        emitSnapshotEvent('SNAPSHOT_EXPIRED', {
          correlationId: cid,
          countryCode,
          snapshotId: existing.snapshotId || null,
          failureCode: check.error,
        });
      }
    } else {
      emitSnapshotEvent('SNAPSHOT_NOT_FOUND', { correlationId: cid, countryCode });
    }

    if (!allowBootstrap || typeof pricingInputLoader !== 'function') {
      return { ok: false, status: 503, error: existing ? 'SNAPSHOT_EXPIRED' : 'SNAPSHOT_NOT_FOUND' };
    }

    const coalesceKey = `${envCfg.environment}:${countryCode}:${PRICING_ALGORITHM_VERSION}`;
    let pending = inflightSnapshotGenerations.get(coalesceKey);
    if (!pending) {
      pending = (async () => {
        emitSnapshotEvent('SNAPSHOT_GENERATION_STARTED', { correlationId: cid, countryCode });
        let inputs;
        try {
          inputs = await pricingInputLoader(countryCode, { env, origin: snapshotOrigin, nowMs });
        } catch (err) {
          const code = /^(BILLING_FX_UNAVAILABLE|BILLING_PPP_UNAVAILABLE|BILLING_REGION_INVALID|PRICING_PROVIDER_INVALID|PRICING_PROVIDER_UNAVAILABLE|PRICING_PROVIDER_UNEXPECTED_REDIRECT)$/.test(err?.code || err?.message || '')
            ? (err.code || err.message)
            : 'SNAPSHOT_GENERATION_FAILED';
          emitSnapshotEvent('SNAPSHOT_GENERATION_FAILED', {
            correlationId: cid,
            countryCode,
            failureCode: code,
            durationMs: Math.max(0, clock() - startedMs),
          });
          return { ok: false, status: 503, error: code };
        }

        const fxBucket = Math.floor(Number(inputs?.fxFetchedAtMs || nowMs) / 3600000);
        const snapshotId = `snap_${envCfg.environment}_${countryCode}_${PRICING_ALGORITHM_VERSION}_${fxBucket}`;

        let built;
        try {
          built = buildPricingSnapshot({
            snapshotId,
            environment: envCfg.environment,
            countryCode,
            displayCurrency: inputs.displayCurrency,
            paymentCurrency: inputs.paymentCurrency,
            phpToDisplayRate: inputs.phpToDisplayRate,
            displayToPaymentRate: inputs.displayToPaymentRate,
            fxFetchedAtMs: inputs.fxFetchedAtMs,
            pppFetchedAtMs: inputs.pppFetchedAtMs ?? null,
            localPpp: inputs.localPpp ?? null,
            phPpp: inputs.phPpp ?? null,
            previousPhpToDisplayRate: existing && existing.displayCurrency === inputs.displayCurrency && existing.phpToDisplayRate
              ? existing.phpToDisplayRate
              : null,
            source: 'on_demand_resolver',
            nowMs,
          });
          emitSnapshotEvent('SNAPSHOT_GENERATION_SUCCEEDED', {
            correlationId: cid,
            countryCode,
            currency: built.displayCurrency,
            snapshotId: built.snapshotId,
          });
        } catch (err) {
          const code = String(err?.message || '').startsWith('SNAPSHOT_') ? String(err.message).split(':')[0] : 'SNAPSHOT_GENERATION_FAILED';
          emitSnapshotEvent('SNAPSHOT_GENERATION_FAILED', {
            correlationId: cid,
            countryCode,
            failureCode: code,
            durationMs: Math.max(0, clock() - startedMs),
          });
          return { ok: false, status: 503, error: code };
        }

        const postCheck = validatePricingSnapshot(built, {
          expectedCountry: countryCode,
          expectedEnvironment: envCfg.environment,
          expectedAlgorithmVersion: PRICING_ALGORITHM_VERSION,
          nowMs,
        });
        if (!postCheck.ok) {
          emitSnapshotEvent('SNAPSHOT_VALIDATION_FAILED', {
            correlationId: cid,
            countryCode,
            snapshotId: built.snapshotId,
            failureCode: postCheck.error,
          });
          return { ok: false, status: 503, error: postCheck.error };
        }

        try {
          await store.set(col('pricing_snapshots'), built.snapshotId, built, { merge: false });
          emitSnapshotEvent('SNAPSHOT_PUBLICATION_SUCCEEDED', {
            correlationId: cid,
            countryCode,
            currency: built.displayCurrency,
            snapshotId: built.snapshotId,
            outcome: 'generated_and_persisted',
            durationMs: Math.max(0, clock() - startedMs),
          });
        } catch (err) {
          emitSnapshotEvent('SNAPSHOT_PUBLICATION_FAILED', {
            correlationId: cid,
            countryCode,
            snapshotId: built.snapshotId,
            failureCode: 'SNAPSHOT_PUBLICATION_FAILED',
            durationMs: Math.max(0, clock() - startedMs),
          });
          return { ok: false, status: 503, error: 'SNAPSHOT_PUBLICATION_FAILED' };
        }

        return { ok: true, snapshot: built, countryCode, nowMs, reused: false };
      })().finally(() => {
        inflightSnapshotGenerations.delete(coalesceKey);
      });
      inflightSnapshotGenerations.set(coalesceKey, pending);
    }

    return pending;
  }

  async function loadActiveSnapshotForCountry(args) {
    return resolveActiveSnapshotForCountry(args);
  }

  async function quoteAdaptiveCapacity({ capacity, edgeCountry, requestedCountry = null }) {
    const snapRes = await loadActiveSnapshotForCountry({ edgeCountry, requestedCountry });
    if (!snapRes.ok) return { status: snapRes.status, body: { error: snapRes.error } };
    const result = buildAdaptiveLicenseQuote({ capacity, snapshot: snapRes.snapshot, nowMs: snapRes.nowMs });
    if (!result.ok) return { status: result.status, body: { error: result.error, message: result.message } };
    return { status: 200, body: { sandbox: envCfg.isSandbox, environment: envCfg.environment, quote: result.quote } };
  }

  async function quoteLicenseExtension({ authUser, licenseId, additionalCapacity, edgeCountry, requestedCountry = null }) {
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const id = String(licenseId || '').trim();
    if (!id) return { status: 400, body: { error: 'LICENSE_ID_INVALID' } };
    const [order, ent] = await Promise.all([
      store.get(col('orders'), id),
      store.get(col('entitlements'), id),
    ]);
    if (!order || !ent || !isLicenseOwnedBy({ order, entitlement: ent, authUser, envLabel: envCfg.environment })) {
      return { status: 404, body: { error: 'LICENSE_NOT_FOUND' } };
    }
    const elig = evaluateLicenseExtensionEligibility({ order, entitlement: ent, envLabel: envCfg.environment });
    if (!elig.eligible) {
      return { status: 422, body: { error: elig.code, message: elig.reason } };
    }
    const snapRes = await loadActiveSnapshotForCountry({ edgeCountry, requestedCountry });
    if (!snapRes.ok) return { status: snapRes.status, body: { error: snapRes.error } };
    const q = buildCapacityExtensionQuote({
      currentEffectiveCapacity: elig.currentEffectiveCapacity,
      additionalCapacity,
      snapshot: snapRes.snapshot,
      nowMs: snapRes.nowMs,
    });
    if (!q.ok) {
      return { status: q.status, body: { error: q.error, message: q.message, ...(q.minimumRequiredMinor ? { minimumRequiredMinor: q.minimumRequiredMinor } : {}) } };
    }
    return {
      status: 200,
      body: {
        sandbox: envCfg.isSandbox,
        environment: envCfg.environment,
        licenseId: id,
        licenseReference: ent.licenseReference || null,
        quote: q.quote,
      },
    };
  }

  async function createCapacityExtensionIntent({
    authUser,
    licenseId,
    additionalCapacity,
    edgeCountry,
    requestedCountry = null,
    clientNonce,
  }) {
    if (envCfg.checkoutSuspended) {
      return { status: 503, body: { error: 'BILLING_CHECKOUT_SUSPENDED', code: 'BILLING_CHECKOUT_SUSPENDED' } };
    }
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const id = String(licenseId || '').trim();
    if (!id) return { status: 400, body: { error: 'LICENSE_ID_INVALID' } };

    const [parentOrder, parentEnt] = await Promise.all([
      store.get(col('orders'), id),
      store.get(col('entitlements'), id),
    ]);
    if (!parentOrder || !parentEnt || !isLicenseOwnedBy({ order: parentOrder, entitlement: parentEnt, authUser, envLabel: envCfg.environment })) {
      return { status: 404, body: { error: 'LICENSE_NOT_FOUND' } };
    }
    const elig = evaluateLicenseExtensionEligibility({ order: parentOrder, entitlement: parentEnt, envLabel: envCfg.environment });
    if (!elig.eligible) {
      return { status: 422, body: { error: elig.code, message: elig.reason } };
    }
    const snapRes = await loadActiveSnapshotForCountry({ edgeCountry, requestedCountry });
    if (!snapRes.ok) return { status: snapRes.status, body: { error: snapRes.error } };
    const q = buildCapacityExtensionQuote({
      currentEffectiveCapacity: elig.currentEffectiveCapacity,
      additionalCapacity,
      snapshot: snapRes.snapshot,
      nowMs: snapRes.nowMs,
    });
    if (!q.ok) {
      return { status: q.status, body: { error: q.error, message: q.message } };
    }

    if (!String(clientNonce || '').trim()) return { status: 400, body: { error: 'OPERATION_ID_REQUIRED' } };
    const institutionId = authUser.institutionId || authUser.uid;
    const extOrderId = await computeExtensionIntentId({
      uid: authUser.uid,
      institutionId,
      licenseId: '',
      additionalCapacity: '',
      clientNonce,
    });

    const result = await store.runTransaction(async (tx) => {
      const existing = await tx.get(col('orders'), extOrderId);
      if (existing) {
        if (existing.targetLicenseId !== id || existing.additionalCapacity !== q.quote.additionalCapacity) return { error: 'OPERATION_ID_CONFLICT' };
        return { created: false, order: existing };
      }
      // Re-read inside the transaction: the license may have changed since the quote.
      const order = await tx.get(col('orders'), id);
      let license = await tx.get(col('entitlements'), id);
      if (!order || !license || !isLicenseOwnedBy({ order, entitlement: license, authUser, envLabel: envCfg.environment })) return { error: 'LICENSE_NOT_FOUND' };
      const fresh = evaluateLicenseExtensionEligibility({ order, entitlement: license, envLabel: envCfg.environment });
      if (!fresh.eligible) return { error: fresh.code };
      if (fresh.currentEffectiveCapacity !== q.quote.currentEffectiveCapacity) return { error: 'QUOTE_STALE' };
      const heldId = license.pendingExtension?.orderId;
      const held = heldId ? await tx.get(col('orders'), heldId) : null;
      let abandoned = null;
      let reservation;
      try {
        // Release only if checkout was never attempted and the quote has lapsed.
        if (held && !held.paddleTransactionId && !held.checkoutLeaseUntilMs && !held.checkoutPendingSinceMs && held.P_o === PAYMENT_STATES.UNPAID && held.R_o === REVIEW_STATES.NONE && snapRes.nowMs > Number(held.quoteExpiresAtMs)) {
          license = { ...license, ...releaseReservation(license, { base: getBaseCapacity(license), orderId: heldId }) };
          abandoned = { ...held, orderStatus: ORDER_STATES.EXPIRED, status: 'expired', updatedAtMs: snapRes.nowMs };
        }
        reservation = reserveExtension(license, { base: getBaseCapacity(license), orderId: extOrderId, qty: q.quote.additionalCapacity });
      } catch (err) {
        if (!err.code) throw err;
        return { error: err.code };
      }
      if (abandoned) await tx.set(col('orders'), heldId, abandoned);
      const nowMs = snapRes.nowMs;
      const nowIso = new Date(nowMs).toISOString();
      const quoteExpiresAtMs = nowMs + DEFAULT_QUOTE_TTL_MS;
      const extOrder = {
        id: extOrderId,
        orderId: extOrderId,
        purchaseIntentId: extOrderId,
        orderType: 'capacity_extension',
        targetLicenseId: id,
        targetLicenseReference: parentEnt.licenseReference || null,
        baseCapacityAtPurchase: getBaseCapacity(parentEnt),
        effectiveCapacityBefore: q.quote.currentEffectiveCapacity,
        additionalCapacity: q.quote.additionalCapacity,
        proposedEffectiveCapacity: q.quote.proposedEffectiveCapacity,
        electionAllowanceDelta: 0,
        uid: authUser.uid,
        institutionId: String(institutionId),
        organizationName: parentOrder.organizationName || null,
        environment: envCfg.environment,
        tier: parentOrder.tier,
        planKey: parentOrder.planKey,
        maxRegisteredVoters: q.quote.proposedEffectiveCapacity,
        plan: {
          id: parentOrder.tier,
          code: 'capacity_extension',
          name: `Capacity Extension (+${q.quote.additionalCapacity.toLocaleString('en-US')} voters)`,
          maxVoters: q.quote.proposedEffectiveCapacity,
          maxRegisteredVoters: q.quote.proposedEffectiveCapacity,
        },
        snapshotId: snapRes.snapshot.snapshotId,
        algorithmVersion: q.quote.algorithmVersion,
        countryCode: snapRes.snapshot.countryCode,
        displayCurrency: q.quote.displayCurrency,
        displayAmountMinor: q.quote.displayAmountMinor,
        paymentCurrency: q.quote.paymentCurrency,
        paymentAmountMinor: q.quote.paymentAmountMinor,
        quoteExpiresAtMs,
        expiresAt: new Date(quoteExpiresAtMs).toISOString(),
        paddleTransactionId: null,
        transactionId: null,
        capturedTransactionIds: [],
        orderStatus: ORDER_STATES.CREATED,
        status: 'created',
        P_o: PAYMENT_STATES.UNPAID,
        A_o: ACCESS_STATES.NOT_ISSUED,
        B_o: 'UNBOUND',
        D_o: 'NONE',
        R_o: REVIEW_STATES.NONE,
        lastProviderTxUpdatedAtMs: 0,
        lastAdjustmentUpdatedAtMs: 0,
        lastAdjustmentCount: 0,
        projectionVersion: 0,
        checkoutLeaseUntilMs: null,
        checkoutPendingSinceMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await tx.set(col('orders'), extOrderId, extOrder);
      const reserved = { ...license, ...reservation };
      if (signingSecret) reserved.signature = await signEntitlement(reserved, signingSecret, 'v1');
      await tx.set(col('entitlements'), id, reserved);
      return { created: true, order: extOrder };
    });
    if (result.error) return { status: 409, body: { error: result.error } };

    return {
      status: result.created ? 201 : 200,
      body: {
        sandbox: envCfg.isSandbox,
        environment: envCfg.environment,
        order: toSafeOrderView(result.order),
        extension: {
          extensionOrderId: result.order.orderId,
          targetLicenseId: id,
          targetLicenseReference: parentEnt.licenseReference || null,
          additionalCapacity: result.order.additionalCapacity,
          effectiveCapacityBefore: result.order.effectiveCapacityBefore,
          proposedEffectiveCapacity: result.order.proposedEffectiveCapacity,
          electionAllowanceDelta: 0,
        },
        idempotentReplay: !result.created,
      },
    };
  }

  async function getLicenseCapacityHistory({ authUser, licenseId, limit = 50 }) {
    if (!authUser?.uid) return { status: 401, body: { error: 'UNAUTHORIZED' } };
    const id = String(licenseId || '').trim();
    if (!id) return { status: 400, body: { error: 'LICENSE_ID_INVALID' } };
    const [order, ent] = await Promise.all([
      store.get(col('orders'), id),
      store.get(col('entitlements'), id),
    ]);
    if (!order || !ent || !isLicenseOwnedBy({ order, entitlement: ent, authUser, envLabel: envCfg.environment })) {
      return { status: 404, body: { error: 'LICENSE_NOT_FOUND' } };
    }
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const extDocs = await store.queryIndexed(col('capacity_extensions'), {
      where: [['licenseId', '==', id]],
      orderBy: [['createdAtMs', 'DESCENDING']],
      limit: safeLimit,
    });
    const scoped = (extDocs || []).filter((e) => e && e.uid === authUser.uid && (e.environment || envCfg.environment) === envCfg.environment);
    const baseCap = getBaseCapacity(ent);
    const effective = getEffectiveCapacity(ent); // from the license, never from a history page
    const capSummary = { baseCapacity: baseCap, additionalCapacity: effective - baseCap, effectiveCapacity: effective };
    return {
      status: 200,
      body: {
        sandbox: envCfg.isSandbox,
        environment: envCfg.environment,
        licenseId: id,
        licenseReference: ent.licenseReference || null,
        baseCapacity: capSummary.baseCapacity,
        additionalCapacity: capSummary.additionalCapacity,
        effectiveCapacity: capSummary.effectiveCapacity,
        electionAllowance: 1,
        extensions: scoped.map(toPublicExtensionView).filter(Boolean),
      },
    };
  }

  return {
    environment: envCfg.environment,
    collectionPrefix: prefix,
    getAdaptiveCapacityConfig,
    resolveActiveSnapshotForCountry,
    quoteAdaptiveCapacity,
    quoteLicenseExtension,
    createCapacityExtensionIntent,
    getLicenseCapacityHistory,
    recoverCapacityExtension,
    createOrGetPurchaseIntent,
    listUserOrders,
    listUserLicenses,
    getUserLicense,
    initiateCheckout,
    handleWebhookIngress,
    processInboxEvent,
    reconcileOrder,
    bindEntitlementToElection,
    registerVoterAtomic,
  };
}
