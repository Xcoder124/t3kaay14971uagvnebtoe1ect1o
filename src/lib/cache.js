// Per-isolate memory helpers: free, zero-KV, zero-Firestore.
// Isolates are not shared, so everything here is "best effort, short TTL".
// Anything that MUST be globally exact (ballot atomicity, admin revocation) stays in Firestore.

const store = new Map();
const MAX_ENTRIES = 2000;

function sweep(now) {
  if (store.size < MAX_ENTRIES) return;
  for (const [k, v] of store) if (v.exp <= now) store.delete(k);
  if (store.size >= MAX_ENTRIES) store.clear();
}

/** Return cached value for `key` or compute it. In-flight calls are shared (no stampede). */
export async function memo(key, ttlMs, fn) {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.exp > now) return hit.p;
  sweep(now);
  const p = Promise.resolve().then(fn);
  store.set(key, { exp: now + ttlMs, p });
  p.catch(() => { if (store.get(key)?.p === p) store.delete(key); });
  return p;
}

/** Drop cached entries whose key starts with `prefix` (or everything when omitted). */
export function invalidate(prefix = "") {
  if (!prefix) return store.clear();
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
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
    const blocked = await env.EBOTO_CACHE.get(`rlb:${key}`).catch(() => null);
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
      await env.EBOTO_CACHE.put(`rlb:${key}`, String(b.reset), { expirationTtl: ttl }).catch(() => {});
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
