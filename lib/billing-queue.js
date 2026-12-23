// E-Boto Durable Asynchronous Payment Processing (PAY-ENG-FINAL-002 / F002-A)
// Implements the transactional outbox + Cloudflare Queue dispatch + fenced lease
// consumer architecture shown in the final webhook processing diagram:
//
//   Paddle webhook -> Verify & persist (Firestore inbox)
//                  -> HTTP 200 ACK
//                  -> Cloudflare Queue (opaque { eventId, eventType, environment } ref)
//                  -> Payment processor (fenced lease + verify provider state)
//                  -> Atomic, idempotent entitlement issuance
//
//   Recovery cron independently recovers:
//     - PENDING_DISPATCH / DISPATCH_FAILED events (failed queue publication)
//     - Expired processing leases (crashed/terminated consumers)
//     - Due retries honoring nextRetryAtMs (backoff + full jitter)

import { billingCol, DEFAULT_MAX_INBOX_RETRIES } from './billing-env.js';
import { computeFullJitterBackoffMs } from './billing-reconciliation.js';

export const DISPATCH_STATES = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  PENDING_DISPATCH: 'PENDING_DISPATCH',
  DISPATCHED: 'DISPATCHED',
  DISPATCH_FAILED: 'DISPATCH_FAILED',
});

function makeLeaseId(nowMs, rand = Math.random) {
  const r = Math.floor(rand() * 0xffffffff).toString(16).padStart(8, '0');
  return `lease_${nowMs.toString(36)}_${r}`;
}

/**
 * Attempt to publish an opaque reference message to Cloudflare Queue and
 * durably record dispatch outcome on the webhook_inbox row.
 * Never throws: dispatch failures remain recoverable by the scheduled sweep.
 */
export async function dispatchInboxEvent({
  store,
  queue,
  collectionPrefix = 'billing_sandbox',
  eventId,
  eventType,
  environment,
  nowMs = Date.now(),
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  if (!queue || typeof queue.send !== 'function') {
    return { dispatched: false, reason: 'QUEUE_BINDING_ABSENT' };
  }
  try {
    // Opaque reference only — zero sensitive webhook payloads in queue messages
    await queue.send({
      eventId: String(eventId),
      eventType: String(eventType || ''),
      environment: String(environment || 'sandbox'),
    });
    try {
      await store.runTransaction(async (tx) => {
        const cur = await tx.get(col('webhook_inbox'), eventId);
        if (!cur) return;
        cur.dispatchStatus = DISPATCH_STATES.DISPATCHED;
        cur.dispatchedAtMs = nowMs;
        cur.dispatchAttempts = Number(cur.dispatchAttempts || 0) + 1;
        cur.lastDispatchError = null;
        await tx.set(col('webhook_inbox'), eventId, cur);
      });
      return { dispatched: true, dispatchStateUpdated: true };
    } catch (stateErr) {
      return {
        dispatched: true,
        dispatchStateUpdated: false,
        reason: String(stateErr?.message || 'DISPATCH_STATE_UPDATE_FAILED').slice(0, 120),
      };
    }
  } catch (err) {
    const reason = String(err?.message || 'QUEUE_SEND_FAILED').slice(0, 120);
    await store.runTransaction(async (tx) => {
      const cur = await tx.get(col('webhook_inbox'), eventId);
      if (!cur) return;
      cur.dispatchStatus = DISPATCH_STATES.DISPATCH_FAILED;
      cur.dispatchAttempts = Number(cur.dispatchAttempts || 0) + 1;
      cur.lastDispatchError = reason;
      await tx.set(col('webhook_inbox'), eventId, cur);
    }).catch(() => {});
    return { dispatched: false, reason };
  }
}

/**
 * Atomically acquire a fenced processing lease for a webhook_inbox event.
 * Returns null if the event is already PROCESSED/IGNORED/DEAD_LETTER, in backoff,
 * or actively leased by another live worker.
 */
export async function acquireInboxLease({
  store,
  collectionPrefix = 'billing_sandbox',
  eventId,
  nowMs = Date.now(),
  leaseDurationMs = 30_000,
  ignoreBackoff = false,
  rand = Math.random,
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  return store.runTransaction(async (tx) => {
    const fresh = await tx.get(col('webhook_inbox'), eventId);
    if (!fresh || fresh.status !== 'PENDING') return null;
    if (!ignoreBackoff && fresh.nextRetryAtMs && Number(fresh.nextRetryAtMs) > nowMs) return null;
    if (fresh.leaseUntilMs && Number(fresh.leaseUntilMs) > nowMs) return null;

    const leaseId = makeLeaseId(nowMs, rand);
    const fencingToken = Number(fresh.fencingToken || 0) + 1;
    fresh.leaseId = leaseId;
    fresh.fencingToken = fencingToken;
    fresh.leaseUntilMs = nowMs + leaseDurationMs;
    await tx.set(col('webhook_inbox'), eventId, fresh);
    return {
      eventId,
      leaseId,
      fencingToken,
      attempts: Number(fresh.attempts || 0),
      eventType: fresh.eventType,
      leaseUntilMs: fresh.leaseUntilMs,
    };
  });
}

/**
 * Renew an active lease only if the caller still owns the exact leaseId & fencingToken.
 */
export async function renewInboxLease({
  store,
  collectionPrefix = 'billing_sandbox',
  eventId,
  leaseId,
  fencingToken,
  nowMs = Date.now(),
  leaseDurationMs = 30_000,
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  return store.runTransaction(async (tx) => {
    const cur = await tx.get(col('webhook_inbox'), eventId);
    if (!cur || cur.status !== 'PENDING') return { ok: false, reason: 'NOT_PENDING' };
    if (cur.leaseId !== leaseId || Number(cur.fencingToken || 0) !== Number(fencingToken)) {
      return { ok: false, reason: 'STALE_LEASE_FENCED' };
    }
    cur.leaseUntilMs = nowMs + leaseDurationMs;
    await tx.set(col('webhook_inbox'), eventId, cur);
    return { ok: true, leaseUntilMs: cur.leaseUntilMs };
  });
}

/**
 * Record a processing failure, schedule jittered retry or move to dead-letter,
 * strictly fenced by (leaseId, fencingToken) so stale workers cannot overwrite newer state.
 */
export async function recordInboxFailureFenced({
  store,
  collectionPrefix = 'billing_sandbox',
  eventId,
  leaseId,
  fencingToken,
  attempts,
  reason,
  terminal = false,
  nowMs = Date.now(),
  maxRetryAttempts = DEFAULT_MAX_INBOX_RETRIES,
  rand = Math.random,
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  const nextAttempts = Number(attempts || 0) + 1;
  const deadLetter = terminal === true || nextAttempts >= maxRetryAttempts;
  const safeReason = String(reason || 'PROCESSING_FAILED').slice(0, 120);

  return store.runTransaction(async (tx) => {
    const cur = await tx.get(col('webhook_inbox'), eventId);
    if (!cur || cur.status === 'PROCESSED' || cur.status === 'IGNORED') {
      return { updated: false, skipped: true };
    }
    // Stale-worker fencing guard
    if (cur.leaseId !== leaseId || Number(cur.fencingToken || 0) !== Number(fencingToken)) {
      return { updated: false, fenced: true };
    }
    cur.attempts = nextAttempts;
    cur.leaseId = null;
    cur.leaseUntilMs = null;
    cur.lastError = safeReason;
    cur.status = deadLetter ? 'DEAD_LETTER' : 'PENDING';
    cur.nextRetryAtMs = deadLetter
      ? null
      : nowMs + computeFullJitterBackoffMs({ attempt: nextAttempts, rand });
    await tx.set(col('webhook_inbox'), eventId, cur);

    if (deadLetter) {
      await tx.set(col('dead_letter'), eventId, {
        eventId,
        eventType: cur.eventType,
        attempts: nextAttempts,
        reason: safeReason,
        deadLetteredAt: new Date(nowMs).toISOString(),
        environment: collectionPrefix,
      });
      await tx.set(col('alerts'), `dlq_${eventId}`, {
        alertId: `dlq_${eventId}`,
        severity: 'P1',
        code: 'WEBHOOK_DEAD_LETTERED',
        eventId,
        reason: safeReason,
        createdAtMs: nowMs,
        resolved: false,
      });
    }
    return { updated: true, deadLetter, attempts: nextAttempts, nextRetryAtMs: cur.nextRetryAtMs };
  });
}

/**
 * Process a single inbox event end-to-end under a fenced lease.
 * Shared by both Cloudflare Queue consumer and scheduled recovery sweep.
 */
export async function processInboxEventWithLease({
  store,
  processInboxEvent,
  collectionPrefix = 'billing_sandbox',
  eventId,
  nowMs = Date.now(),
  leaseDurationMs = 30_000,
  maxRetryAttempts = DEFAULT_MAX_INBOX_RETRIES,
  rand = Math.random,
}) {
  const lease = await acquireInboxLease({
    store,
    collectionPrefix,
    eventId,
    nowMs,
    leaseDurationMs,
    rand,
  });
  if (!lease) {
    return { ok: false, skipped: true, reason: 'LEASE_UNAVAILABLE_OR_BACKOFF' };
  }

  try {
    const res = await processInboxEvent(eventId, {
      leaseId: lease.leaseId,
      fencingToken: lease.fencingToken,
    });
    if (res?.ok || res?.skipped) {
      return { ...res, leaseId: lease.leaseId, fencingToken: lease.fencingToken };
    }
    if (res?.fenced) {
      return { ok: false, fenced: true, reason: 'STALE_LEASE_FENCED' };
    }
    const fail = await recordInboxFailureFenced({
      store,
      collectionPrefix,
      eventId,
      leaseId: lease.leaseId,
      fencingToken: lease.fencingToken,
      attempts: lease.attempts,
      reason: res?.reason || 'PROCESSING_FAILED',
      terminal: res?.terminal === true,
      nowMs,
      maxRetryAttempts,
      rand,
    });
    return {
      ok: false,
      deadLetter: fail.deadLetter === true,
      fenced: fail.fenced === true,
      reason: res?.reason || 'PROCESSING_FAILED',
      attempts: fail.attempts,
      nextRetryAtMs: fail.nextRetryAtMs,
    };
  } catch (err) {
    const fail = await recordInboxFailureFenced({
      store,
      collectionPrefix,
      eventId,
      leaseId: lease.leaseId,
      fencingToken: lease.fencingToken,
      attempts: lease.attempts,
      reason: err?.message || 'UNKNOWN_ERROR',
      terminal: false,
      nowMs,
      maxRetryAttempts,
      rand,
    });
    return {
      ok: false,
      deadLetter: fail.deadLetter === true,
      fenced: fail.fenced === true,
      reason: String(err?.message || 'UNKNOWN_ERROR').slice(0, 120),
      attempts: fail.attempts,
      nextRetryAtMs: fail.nextRetryAtMs,
    };
  }
}

/**
 * Cloudflare Queues batch consumer handler.
 * Processes messages with bounded concurrency and safe ack/retry semantics.
 * A message is always ack'd once durably handled (PROCESSED, IGNORED, DEAD_LETTER,
 * or scheduled with nextRetryAtMs in Firestore so the cron handles backoff retries).
 */
export async function handleBillingQueueBatch({
  batch,
  store,
  processInboxEvent,
  collectionPrefix = 'billing_sandbox',
  expectedEnvironment = 'sandbox',
  nowMs = Date.now(),
  maxConcurrency = 5,
  maxRetryAttempts = DEFAULT_MAX_INBOX_RETRIES,
  rand = Math.random,
}) {
  const messages = Array.isArray(batch?.messages) ? batch.messages : [];
  const results = { acked: 0, retried: 0, ignored: 0, deadLettered: 0, fenced: 0 };

  const worker = async (msg) => {
    const body = msg?.body || {};
    const eventId = String(body.eventId || '').trim();
    const msgEnv = String(body.environment || '').trim().toLowerCase();
    if (!eventId || (msgEnv && msgEnv !== expectedEnvironment)) {
      msg?.ack?.();
      results.ignored += 1;
      return;
    }

    const res = await processInboxEventWithLease({
      store,
      processInboxEvent,
      collectionPrefix,
      eventId,
      nowMs,
      maxRetryAttempts,
      rand,
    });

    if (res.fenced) {
      results.fenced += 1;
      msg?.ack?.();
      return;
    }
    if (res.deadLetter) {
      results.deadLettered += 1;
      msg?.ack?.();
      return;
    }
    if (res.ok || res.skipped) {
      results.acked += 1;
      msg?.ack?.();
      return;
    }
    // Retryable failure is durably recorded with nextRetryAtMs in Firestore.
    // Re-queueing with a short delay or relying on the recovery sweep avoids tight spin loops.
    results.retried += 1;
    if (typeof msg?.retry === 'function') {
      msg.retry({ delaySeconds: Math.max(5, Math.min(300, Math.ceil(((res.nextRetryAtMs || nowMs + 5000) - nowMs) / 1000))) });
    }
  };

  for (let i = 0; i < messages.length; i += maxConcurrency) {
    const chunk = messages.slice(i, i + maxConcurrency);
    await Promise.all(chunk.map(worker));
  }
  return results;
}

/**
 * Controlled operator action: safely requeue a DEAD_LETTER event back to PENDING
 * without modifying its historical audit trail.
 */
export async function requeueDeadLetterEvent({
  store,
  collectionPrefix = 'billing_sandbox',
  eventId,
  operatorId,
  nowMs = Date.now(),
}) {
  const col = (n) => billingCol(collectionPrefix, n);
  return store.runTransaction(async (tx) => {
    const cur = await tx.get(col('webhook_inbox'), eventId);
    if (!cur || cur.status !== 'DEAD_LETTER') {
      return { ok: false, reason: 'NOT_DEAD_LETTER' };
    }
    cur.status = 'PENDING';
    cur.attempts = 0;
    cur.leaseId = null;
    cur.leaseUntilMs = null;
    cur.nextRetryAtMs = nowMs;
    cur.dispatchStatus = DISPATCH_STATES.PENDING_DISPATCH;
    cur.requeuedAtMs = nowMs;
    cur.requeuedBy = String(operatorId || 'operator');
    await tx.set(col('webhook_inbox'), eventId, cur);

    const dlq = await tx.get(col('dead_letter'), eventId);
    if (dlq) {
      dlq.requeuedAt = new Date(nowMs).toISOString();
      dlq.requeuedBy = String(operatorId || 'operator');
      await tx.set(col('dead_letter'), eventId, dlq);
    }
    return { ok: true, eventId };
  });
}
