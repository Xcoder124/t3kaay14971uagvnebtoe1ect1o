import { validElectionId } from './election-scope.js';
import { firestoreRunQuery, firestoreCommit, buildDeleteWrite } from './firebase.js';

// Only temporary recovery documents; never ledger or audit collections.
function validRecoveryIdentity(record) {
  const id = record?._docId;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,139}$/.test(id)) return false;
  if (record.schemaVersion === 2) return validElectionId(record.electionId) && id.startsWith(record.electionId + '_') && id.length > 11 && /^[A-Za-z0-9_-]{1,128}$/.test(id.slice(11));
  // Retain the existing expiry policy for legacy temporary receipts, not unknown schemas.
  return record.schemaVersion == null && !/^[A-Za-z0-9]{10}_/.test(id);
}
export async function cleanupExpiredReceipts(env, now = Date.now()) {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error('Invalid cleanup clock');
  const rows = await firestoreRunQuery(env, 'receipt_recovery', {
    where: [{ field: 'expiresAtMs', op: 'LESS_THAN_OR_EQUAL', value: now }],
    limit: 50
  });
  const writes = rows.filter(r => Number.isSafeInteger(r.expiresAtMs) && r.expiresAtMs > 0 && r.expiresAtMs <= now && typeof r.sealed === 'string' && r.sealed.length > 0 && validRecoveryIdentity(r) && typeof r._updateTime === 'string' && r._updateTime.length > 0).map(r => buildDeleteWrite(env, `receipt_recovery/${r._docId}`, { updateTime: r._updateTime }));
  // A conflict aborts the whole batch; the next scheduled run retries fresh data.
  if (writes.length) await firestoreCommit(env, writes);
  return { scanned: rows.length, deleted: writes.length, skipped: rows.length - writes.length };
}
