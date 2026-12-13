import { bindingCall, countResource } from "./read-telemetry.js";
import { recordEstimatedReads } from "./read-telemetry.js";
import { AsyncLocalStorage } from "node:async_hooks";

// Per-isolate memory helpers: free, zero-KV, zero-Firestore.
// Isolates are not shared, so everything here is "best effort, short TTL".
// Anything that MUST be globally exact (ballot atomicity, admin revocation) stays in Firestore.

const DAILY_QUOTA_DEFAULT = 50000;
const PHT_RESET_OFFSET_MS = 8 * 3600 * 1000; // 4:00 PM PHT == 08:00 UTC

const store = new Map();
// Tokens only: never retain a promise from another Worker invocation.
const pending = new Map();

const MAX_ENTRIES = 2000;
const routeStorage = new AsyncLocalStorage();

let meterDayKey = getQuotaDayKey(Date.now());
let totalReadsToday = 0;
const readsByRoute = new Map();
let quotaExhaustedUntilMs = 0;

function getQuotaDayKey(nowMs = Date.now()) {
  return Math.floor((nowMs - PHT_RESET_OFFSET_MS) / 86400_000);
}

function ensureCurrentDay() {
  const key = getQuotaDayKey(Date.now());
  if (key !== meterDayKey) {
    meterDayKey = key;
    totalReadsToday = 0;
    readsByRoute.clear();
  }
}

export function runWithRouteContext(route, fn) {
  return routeStorage.run({ route: route || "_unknown", inFlight: new Map() }, fn);
}

export function recordFirestoreRead(count = 1, explicitRoute = null) {
  const n = Number(count) || 0;
  if (n <= 0) return;
  ensureCurrentDay();
  totalReadsToday += n;
  recordEstimatedReads(n);
  const route = explicitRoute || routeStorage.getStore()?.route || "_background";
  readsByRoute.set(route, (readsByRoute.get(route) || 0) + n);
}

export function markQuotaExhausted(ttlMs = 60_000) {
  quotaExhaustedUntilMs = Math.max(quotaExhaustedUntilMs, Date.now() + ttlMs);
}

export function isQuotaExhausted() {
  return Date.now() < quotaExhaustedUntilMs;
}

export function getBudgetMode(dailyQuota = DAILY_QUOTA_DEFAULT) {
  ensureCurrentDay();
  const quota = Math.max(1, Number(dailyQuota) || DAILY_QUOTA_DEFAULT);
  const pct = (totalReadsToday / quota) * 100;
  let mode = "normal";
  if (pct >= 95) mode = "emergency";
  else if (pct >= 80) mode = "conserve";
  else if (pct >= 60) mode = "elevated";

  const nextResetMs = (meterDayKey + 1) * 86400_000 + PHT_RESET_OFFSET_MS;
  return {
    mode,
    totalReads: totalReadsToday,
    dailyQuota: quota,
    pct: Math.round(pct * 100) / 100,
    nextResetAt: new Date(nextResetMs).toISOString()
  };
}

export function getReadMeterSnapshot(dailyQuota = DAILY_QUOTA_DEFAULT) {
  const budget = getBudgetMode(dailyQuota);
  const routes = Array.from(readsByRoute.entries())
    .map(([route, reads]) => ({ route, reads }))
    .sort((a, b) => b.reads - a.reads);
  return {
    ...budget,
    quotaExhausted: isQuotaExhausted(),
    routes,
    cacheKeys: store.size
  };
}

function getTtlMultiplier(mode) {
  if (mode === "emergency") return 8;
  if (mode === "conserve") return 4;
  if (mode === "elevated") return 2;
  return 1;
}

function sweep(now) {
  if (store.size < MAX_ENTRIES) return;
  for (const [k, v] of store) if (v.exp <= now) store.delete(k);
  if (store.size >= MAX_ENTRIES) { store.clear(); pending.clear(); }
}

/**
 * Isolate-memory value cache with request-local single-flight.
 * Stores resolved values only (never cross-request Promises).
 */
export async function memo(key, ttlMs, fn, options = {}) {
  const {
    bypass = false,
    allowStaleOnEmergency = true,
    scaleWithBudget = true,
    dailyQuota = DAILY_QUOTA_DEFAULT
  } = options;

  const now = Date.now();
  const budget = getBudgetMode(dailyQuota);
  const effectiveTtl = scaleWithBudget ? ttlMs * getTtlMultiplier(budget.mode) : ttlMs;
  const hit = store.get(key);

  if (!bypass && hit) {
    if (hit.exp > now) {
      countResource('cacheHits');
      return hit.val;
    }
    if (allowStaleOnEmergency && budget.mode === "emergency") { countResource("cacheStaleHits"); return hit.val; }
  }

  const inFlight = routeStorage.getStore()?.inFlight;
  const prior = inFlight?.get(key);
  // Invalidation and explicit replacement detach earlier loaders, even in this request.
  if (!bypass && prior && pending.get(key) === prior.token) { countResource("cacheJoinedLoads"); return prior.promise; }

  sweep(now);
  const token = Symbol(key);
  pending.set(key, token);
  const p = Promise.resolve().then(async () => {
    countResource('cacheLoads');
    const val = await fn();
    if (pending.get(key) === token) {
      const storedAt = Date.now();
      sweep(storedAt);
      if (pending.get(key) === token) store.set(key, { exp: storedAt + effectiveTtl, storedAt, val });
    }
    return val;
  });
  if (!bypass && inFlight) inFlight.set(key, { token, promise: p });
  try {
    return await p;
  } finally {
    if (pending.get(key) === token) pending.delete(key);
    if (inFlight?.get(key)?.token === token) inFlight.delete(key);
  }
}

export function getCacheMeta(key) {
  const hit = store.get(key);
  if (!hit) return { cached: false, ageMs: null, storedAt: null };
  const storedAt = hit.storedAt || null;
  return {
    cached: true,
    ageMs: storedAt ? Math.max(0, Date.now() - storedAt) : 0,
    storedAt
  };
}

export function setCacheValue(key, val, ttlMs) {
  const now = Date.now();
  sweep(now);
  pending.delete(key);
  store.set(key, { exp: now + ttlMs, storedAt: now, val });
}

/** Drop cached entries whose key starts with `prefix` (or everything when omitted). */
export function invalidate(prefix = "") {
  if (!prefix) {
    store.clear();
    pending.clear();
    return;
  }
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
  for (const k of pending.keys()) if (k.startsWith(prefix)) pending.delete(k);
}

// ---- Rate limiting -------------------------------------------------------
// Counting happens in isolate memory (0 KV writes). KV is written ONLY when a key trips
// its limit (one write per offender per window) and, for `shared` buckets, read to
// honour blocks that were tripped in another isolate.
const buckets = new Map();

export async function rateLimit(env, key, maxHits, windowSeconds, { shared = false } = {}) {
  const now = Date.now();
  const winMs = windowSeconds * 1000;

  if (shared && env.EBOTO_CACHE) {
    const blocked = await bindingCall(env.EBOTO_CACHE, 'kv', 'get', `rlb:${key}`).catch(() => null);
    if (blocked && Number(blocked) > now) return { limited: true, count: maxHits };
  }

  let b = buckets.get(key);
  if (!b || b.reset <= now) {
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (v.reset <= now) buckets.delete(k);
      if (buckets.size > 5000) buckets.clear();
    }
    b = { count: 0, reset: now + winMs, tripped: false };
    buckets.set(key, b);
  }
  if (b.count >= maxHits) {
    if (shared && env.EBOTO_CACHE && !b.tripped) {
      b.tripped = true;
      const ttl = Math.max(60, Math.ceil((b.reset - now) / 1000));
      await bindingCall(env.EBOTO_CACHE, 'kv', 'put', `rlb:${key}`, String(b.reset), { expirationTtl: ttl }).catch(() => {});
    }
    return { limited: true, count: b.count };
  }
  b.count++;
  return { limited: false, count: b.count };
}

// Throttle noisy log writes (e.g. repeated FAILED_LOGIN from one IP) to protect Firestore quota.
const seen = new Map();
export function shouldLogOnce(key, everyMs = 60_000) {
  const now = Date.now();
  const last = seen.get(key) || 0;
  if (now - last < everyMs) return false;
  if (seen.size > 3000) seen.clear();
  seen.set(key, now);
  return true;
}
