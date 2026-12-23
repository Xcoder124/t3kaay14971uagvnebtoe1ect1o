import { reconcileCapacityReservations } from './entitlement-guard.js';
// E-Boto Billing Recovery & Reconciliation Worker (PAY-ENG-FINAL-001)
// Handles:
//   1. Durable webhook_inbox draining with lease ownership, nextRetryAtMs backoff + full jitter,
//      attempt counting on EVERY failure path (including ORDER_NOT_FOUND), and dead-letter alerting.
//   2. Recovering stuck CHECKOUT_RECONCILIATION_REQUIRED orders (releasing after 10m ONLY when
//      a complete provider scan confirms zero matching transactions exist).
//   3. Clearing expired checkout leases.
//   4. Purging expired raw webhook payloads (14-day default retention policy) while preserving ledger.
//   5. Incremental, cursor-paged per-currency reconciliation (never scans entire ledger at once).

import { billingCol, DEFAULT_CHECKOUT_RECOVERY_RELEASE_MS, DEFAULT_MAX_INBOX_RETRIES } from './billing-env.js';
import { dispatchInboxEvent, processInboxEventWithLease } from './billing-queue.js';
import { reconcileCurrencyBuckets, transactionMatchesOrder } from './billing-core.js';
import { ORDER_STATES, PAYMENT_STATES, REVIEW_STATES } from './payment-state.js';

export function computeFullJitterBackoffMs({ attempt, baseMs = 500, capMs = 60_000, rand = Math.random }) {
  const exp = Math.min(capMs, baseMs * (2 ** Math.max(0, attempt)));
  return Math.floor(rand() * exp);
}

export async function runRecoverySweep({
  store,
  provider,
  processInboxEvent,
  queue = null,
  environment = null,
  collectionPrefix = 'billing_sandbox',
  nowMs = Date.now(),
  maxInboxBatch = 50,
  stopAfterProcessed = null,
  maxRetryAttempts = DEFAULT_MAX_INBOX_RETRIES,
  leaseDurationMs = 30_000,
  recoveryReleaseMs = DEFAULT_CHECKOUT_RECOVERY_RELEASE_MS,
  rand = Math.random,
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  const report = {
    startedAt: new Date(nowMs).toISOString(),
    inboxProcessed: 0,
    inboxSkippedBackoff: 0,
    inboxFailed: 0,
    inboxDeadLettered: 0,
    inboxRedispatched: 0,
    inboxFenced: 0,
    checkoutRecovered: 0,
    checkoutReleased: 0,
    checkoutStillMissing: 0,
    leasesCleared: 0,
    rawPayloadsPurged: 0,
  };

  // 1. Drain due PENDING (and retryable FAILED) webhook_inbox rows using indexed status query
  const pendingEvents = await store.queryIndexed(col('webhook_inbox'), {
    where: [['status', '==', 'PENDING'], ['nextRetryAtMs', '<=', nowMs]],
    orderBy: [['nextRetryAtMs', 'ASCENDING']],
    limit: maxInboxBatch,
  });

  for (const evt of pendingEvents) {
    if (evt.nextRetryAtMs && Number(evt.nextRetryAtMs) > nowMs) {
      report.inboxSkippedBackoff += 1;
      continue;
    }
    if (evt.leaseUntilMs && Number(evt.leaseUntilMs) > nowMs) {
      report.inboxSkippedBackoff += 1;
      continue;
    }

    // Re-dispatch events whose initial queue send failed or never happened
    if (queue && typeof queue.send === 'function' && evt.dispatchStatus && evt.dispatchStatus !== 'DISPATCHED') {
      const envName = environment || (collectionPrefix.includes('live') ? 'live' : 'sandbox');
      const d = await dispatchInboxEvent({
        store,
        queue,
        collectionPrefix,
        eventId: evt.eventId,
        eventType: evt.eventType,
        environment: envName,
        nowMs,
      });
      if (d.dispatched) report.inboxRedispatched += 1;
    }

    const res = await processInboxEventWithLease({
      store,
      processInboxEvent,
      collectionPrefix,
      eventId: evt.eventId,
      nowMs,
      leaseDurationMs,
      maxRetryAttempts,
      rand,
    });

    if (res.fenced) {
      report.inboxFenced += 1;
    } else if (res.deadLetter) {
      report.inboxDeadLettered += 1;
    } else if (res.ok) {
      report.inboxProcessed += 1;
    } else if (res.skipped) {
      report.inboxSkippedBackoff += 1;
    } else {
      report.inboxFailed += 1;
    }
    if (Number.isInteger(stopAfterProcessed) && report.inboxProcessed >= stopAfterProcessed) {
      report.interrupted = true;
      break;
    }
  }

  // 2. Reconcile stuck CHECKOUT_RECONCILIATION_REQUIRED orders (indexed query on R_o)
  const stuckOrders = await store.queryIndexed(col('orders'), {
    where: [['R_o', '==', REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED]],
    limit: 50,
  });

  for (const order of stuckOrders) {
    if (order.paddleTransactionId || order.transactionId) continue;
    let lookup;
    try { lookup = await provider.findTransactionByOrderId(order.orderId || order.id); }
    catch { report.checkoutStillMissing++; continue; }
    // Support both legacy `{ id }` and hardened `{ found, scanComplete }` provider shapes
    const foundTx = lookup?.found !== undefined ? lookup.found : (lookup?.id ? lookup : null);
    const scanComplete = lookup?.scanComplete === true;

    if (foundTx && foundTx.id) {
      if (order.plan && order.price?.version && !transactionMatchesOrder(foundTx, order)) {
        report.checkoutStillMissing++;
        continue;
      }
      await store.runTransaction(async (tx) => {
        const fresh = await tx.get(col('orders'), order.orderId || order.id);
        if (!fresh || fresh.paddleTransactionId || fresh.transactionId) return;
        if (fresh.R_o !== REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED) return;
        fresh.paddleTransactionId = foundTx.id;
        fresh.transactionId = foundTx.id;
        fresh.R_o = REVIEW_STATES.NONE;
        fresh.orderStatus = ORDER_STATES.CHECKOUT_READY;
        fresh.status = 'checkout_ready';
        fresh.checkoutLeaseUntilMs = null;
        fresh.updatedAtMs = nowMs;
        fresh.updatedAt = new Date(nowMs).toISOString();
        await tx.set(col('orders'), order.orderId || order.id, fresh);
      });
      report.checkoutRecovered += 1;
    } else {
      const pendingSinceMs = Number(order.checkoutPendingSinceMs || order.updatedAtMs || nowMs);
      if (scanComplete && (nowMs - pendingSinceMs) >= recoveryReleaseMs) {
        // Safe to release ONLY after a complete provider scan confirmed zero transactions exist
        await store.runTransaction(async (tx) => {
          const fresh = await tx.get(col('orders'), order.orderId || order.id);
          if (!fresh || fresh.paddleTransactionId || fresh.transactionId) return;
          if (fresh.R_o !== REVIEW_STATES.CHECKOUT_RECONCILIATION_REQUIRED) return;
          if (Number(fresh.checkoutPendingSinceMs || fresh.updatedAtMs) !== pendingSinceMs) return;
          fresh.R_o = REVIEW_STATES.NONE;
          fresh.orderStatus = ORDER_STATES.CREATED;
          fresh.status = 'created';
          fresh.checkoutLeaseUntilMs = null;
          fresh.checkoutPendingSinceMs = null;
          fresh.updatedAtMs = nowMs;
          fresh.updatedAt = new Date(nowMs).toISOString();
          await tx.set(col('orders'), order.orderId || order.id, fresh);
        });
        report.checkoutReleased += 1;
      } else {
        report.checkoutStillMissing += 1;
      }
    }
  }

  // 3. Clear expired checkout leases on unbound pending orders
  const leasedOrders = await store.queryIndexed(col('orders'), {
    where: [['checkoutLeaseUntilMs', '<', nowMs]],
    limit: 50,
  });
  for (const order of leasedOrders) {
    if (!order.checkoutLeaseUntilMs || order.paddleTransactionId || order.transactionId) continue;
    await store.runTransaction(async (tx) => {
      const fresh = await tx.get(col('orders'), order.orderId || order.id);
      if (!fresh || !fresh.checkoutLeaseUntilMs || fresh.checkoutLeaseUntilMs >= nowMs) return;
      if (fresh.paddleTransactionId || fresh.transactionId) return;
      fresh.checkoutLeaseUntilMs = null;
      fresh.updatedAtMs = nowMs;
      fresh.updatedAt = new Date(nowMs).toISOString();
      await tx.set(col('orders'), order.orderId || order.id, fresh);
    });
    report.leasesCleared += 1;
  }

  // 4. Retention cleanup: purge rawPayload from processed inbox records past retention window (14d default)
  const expirable = await store.queryIndexed(col('webhook_inbox'), {
    where: [['rawPayloadExpiresAtMs', '<', nowMs]],
    limit: 50,
  });
  for (const evt of expirable) {
    if (!evt.rawPayload || evt.status !== 'PROCESSED') continue;
    await store.runTransaction(async (tx) => {
      const cur = await tx.get(col('webhook_inbox'), evt.eventId);
      if (!cur || !cur.rawPayload || cur.status !== 'PROCESSED') return;
      cur.rawPayload = null;
      cur.rawPayloadPurgedAtMs = nowMs;
      await tx.set(col('webhook_inbox'), evt.eventId, cur);
    });
    report.rawPayloadsPurged += 1;
  }

  report.completedAt = new Date(nowMs).toISOString();
  return report;
}

/**
 * Incremental cursor-paged daily reconciliation.
 * Never loads the entire ledger into memory on a single run.
 * Produces discrepancy reports separated by currency bucket.
 */
export async function runIncrementalReconciliation({
  store,
  providerTotalsByCurrency = null,
  collectionPrefix = 'billing_sandbox',
  pageSize = 200,
  maxPages = 5,
  nowMs = Date.now(),
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  const checkpoint = await store.get(col('reconciliation_checkpoints'), 'daily_ledger');
  // A time alone skips equal-time entries. Restart legacy partial windows
  // that have neither a tie breaker nor carried currency totals.
  let lastId = checkpoint?.lastDocumentId || null;
  let cursor = lastId ? checkpoint.lastOccurredAt : null;
  const carried = lastId ? checkpoint.carriedTotals || [] : [];
  const collectedEntries = [];
  let pagesRead = 0;
  let hasMore = false;

  while (pagesRead < maxPages) {
    const page = await store.queryIndexed(col('ledger'), {
      orderBy: [['occurredAt', 'ASCENDING'], ['__name__', 'ASCENDING']],
      startAfterDocument: lastId ? col('ledger') + '/' + lastId : null,
      startAfter: cursor ? [cursor] : null,
      limit: pageSize,
    });
    pagesRead += 1;
    if (page.length === 0) {
      hasMore = false;
      break;
    }
    collectedEntries.push(...page);
    cursor = page[page.length - 1].occurredAt;
    lastId = page.at(-1)._docId || page.at(-1).entryId;
    if (page.length < pageSize) {
      hasMore = false;
      break;
    }
    hasMore = true;
  }

  const totals = reconcileCurrencyBuckets(providerTotalsByCurrency, [...carried, ...collectedEntries]);
  // Persist cursor and the running subtotal together. Missing provider totals
  // are unknown and must never be treated as a provider-reported zero.

  await store.set(col('reconciliation_checkpoints'), 'daily_ledger', {
    checkpointId: 'daily_ledger',
    lastOccurredAt: hasMore ? cursor : null,
    lastDocumentId: hasMore ? lastId : null,
    carriedTotals: hasMore ? totals.currencies.map(({ currency, internalMinor }) => ({
      currency, direction: internalMinor.startsWith('-') ? 'debit' : 'credit',
      amountMinor: internalMinor.replace(/^-/, ''),
    })) : [],
    lastRunAtMs: nowMs,
    entriesScanned: collectedEntries.length,
    complete: !hasMore,
  });

  // Only compare against provider totals when full window scan completes
  const reconciliation = hasMore || !providerTotalsByCurrency
    ? { balanced: null, pendingMorePages: hasMore, currencies: [] }
    : totals;

  // Detect paid-without-entitlement and access-after-refund anomalies (bounded batch)
  const discrepancies = [];
  const paidOrders = await store.queryIndexed(col('orders'), {
    where: [['P_o', '==', PAYMENT_STATES.PAID]],
    limit: 100,
  });
  for (const order of paidOrders) {
    const oid = order.orderId || order.id;
    const ent = await store.get(col('entitlements'), oid);
    if (!ent) {
      discrepancies.push({ type: 'PAID_ORDER_WITHOUT_ENTITLEMENT', orderId: oid, severity: 'P0' });
    }
  }
  const refundedOrders = await store.queryIndexed(col('orders'), {
    where: [['P_o', '==', PAYMENT_STATES.REFUNDED]],
    limit: 100,
  });
  for (const order of refundedOrders) {
    const oid = order.orderId || order.id;
    const ent = await store.get(col('entitlements'), oid);
    if (ent && ['AVAILABLE', 'BOUND'].includes(ent.A_o)) {
      discrepancies.push({ type: 'ACCESS_ACTIVE_AFTER_FULL_REFUND', orderId: oid, severity: 'P0' });
    }
  }

  const incidentNeeded = (reconciliation.balanced === false) || discrepancies.length > 0;
  const incident = incidentNeeded ? {
    incidentId: `recon_${nowMs}`,
    createdAt: new Date(nowMs).toISOString(),
    severity: 'P0',
    unbalancedCurrencies: (reconciliation.currencies || []).filter((c) => !c.balanced),
    discrepancies,
  } : null;

  if (incident) {
    await store.set(col('reconciliation_incidents'), incident.incidentId, incident);
  }

  return {
    checkedAt: new Date(nowMs).toISOString(),
    complete: !hasMore,
    pagesRead,
    entriesScanned: collectedEntries.length,
    balanced: reconciliation.balanced,
    currencies: reconciliation.currencies,
    discrepancies,
    incident,
  };
}

// Alias for callers expecting runDailyReconciliation
export const runDailyReconciliation = runIncrementalReconciliation;

// HF02 operational capacity reservation reconciliation sweep (wired into Worker scheduled cron).

export async function runCapacityReconciliationSweep({
  store,
  collectionPrefix,
  resolveMutationEvidence = null,
  workerId = `cron_cap_${Date.now()}`,
  maxItems = 50,
  nowMs = Date.now(),
}) {
  const defaultResolver = async (reservation) => {
    const resDocId = reservation?.reservationId || `${reservation?.electionId}_${reservation?.idempotencyKey}`;
    const evidenceDoc = await store.get('mutation_evidence', resDocId).catch(() => null);
    if (!evidenceDoc) {
      return { status: 'UNKNOWN', reason: 'mutation_evidence_not_found' };
    }
    const status = String(evidenceDoc.status || 'UNKNOWN').toUpperCase();
    return {
      status,
      evidenceDocId: resDocId,
      route: evidenceDoc.route || null,
      createdCount: Number(evidenceDoc.createdCount ?? 0),
      updatedCount: Number(evidenceDoc.updatedCount ?? 0),
      committedCount: Number(evidenceDoc.createdCount ?? 0),
      releasedCount: Number(evidenceDoc.releasedCount ?? 0),
      confirmedFailed: evidenceDoc.confirmedFailed === true,
      commitTime: evidenceDoc.commitTime || null,
      reason: evidenceDoc.reason || `evidence_${status.toLowerCase()}`,
    };
  };

  return reconcileCapacityReservations({
    store,
    collectionPrefix,
    resolveMutationEvidence: resolveMutationEvidence || defaultResolver,
    workerId,
    maxItems,
    nowMs,
  });
}
