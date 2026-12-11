import { firestoreRunQuery, firestoreCommit, buildDeleteWrite } from './firebase.js';

// Only temporary recovery documents; never ledger or audit collections.
export async function cleanupExpiredReceipts(env, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid cleanup clock');
  const rows = await firestoreRunQuery(env, 'receipt_recovery', {
    where: [{ field: 'expiresAtMs', op: 'LESS_THAN_OR_EQUAL', value: now }],
    limit: 50
  });
  const writes = rows.filter(r => Number.isSafeInteger(r.expiresAtMs) && r.expiresAtMs > 0 && r.expiresAtMs <= now && typeof r.sealed === 'string' && r.sealed.length > 0 && typeof r._docId === 'string' && /^[^/]+$/.test(r._docId) && r._docId !== '.' && r._docId !== '..' && typeof r._updateTime === 'string' && r._updateTime.length > 0).map(r => buildDeleteWrite(env, `receipt_recovery/${r._docId}`, { updateTime: r._updateTime }));
  // A conflict aborts the whole batch; the next scheduled run retries fresh data.
  if (writes.length) await firestoreCommit(env, writes);
  return { scanned: rows.length, deleted: writes.length, skipped: rows.length - writes.length };
}
