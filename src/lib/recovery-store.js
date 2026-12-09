// Short-lived sealed receipt-recovery records live in R2 instead of Firestore.
// Saves 1 Firestore write per vote and removes the cron cleanup scan.
// Add an R2 lifecycle rule (see README_OPTIMIZATION.md) so objects auto-delete after 1 day;
// the app-level expiresAtMs check still enforces the real 15-minute window.
const key = (id) => `receipt_recovery/${encodeURIComponent(id)}.json`;

export async function putRecovery(env, voterId, rec) {
  if (!env.BACKUP_BUCKET) throw new Error("BACKUP_BUCKET not bound");
  const body = JSON.stringify(rec);
  for (let i = 0; i < 2; i++) {
    try {
      await env.BACKUP_BUCKET.put(key(voterId), body, { httpMetadata: { contentType: "application/json" } });
      return true;
    } catch (e) {
      if (i === 1) { console.error("[RECOVERY] R2 put failed:", e?.message); return false; }
    }
  }
  return false;
}

export async function getRecovery(env, voterId) {
  if (!env.BACKUP_BUCKET) return null;
  const obj = await env.BACKUP_BUCKET.get(key(voterId)).catch(() => null);
  if (!obj) return null;
  try { return await obj.json(); } catch { return null; }
}

export async function deleteRecovery(env, voterId) {
  if (!env.BACKUP_BUCKET) return;
  await env.BACKUP_BUCKET.delete(key(voterId)).catch(() => {});
}

export async function deleteAllRecovery(env) {
  if (!env.BACKUP_BUCKET) return 0;
  let n = 0, cursor;
  do {
    const page = await env.BACKUP_BUCKET.list({ prefix: "receipt_recovery/", cursor, limit: 1000 });
    if (page.objects.length) { await env.BACKUP_BUCKET.delete(page.objects.map((o) => o.key)); n += page.objects.length; }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return n;
}
