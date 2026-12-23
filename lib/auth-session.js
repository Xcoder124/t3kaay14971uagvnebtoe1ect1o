// Preserve the earliest deadline across concurrent logins. No cache or new storage.
export function sessionRecord(current, { electionId, nowMs, limitMs, capMs = Infinity }) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(limitMs) || limitMs <= 0 || !(capMs === Infinity || Number.isFinite(capMs))) throw Error('SESSION_INVALID');
  let startedAt = nowMs, expires = nowMs + limitMs;
  if (current !== null) {
    if (!current || current.electionId !== electionId || !Number.isFinite(current.startedAt) || !Number.isFinite(current.sessionExpiresAtMs) || current.sessionExpiresAtMs <= current.startedAt) throw Error('SESSION_INVALID');
    startedAt = current.startedAt;
    expires = current.sessionExpiresAtMs;
  }
  expires = Math.min(expires, capMs);
  if (expires <= nowMs) throw Error('SESSION_EXPIRED');
  return { electionId, startedAt, lastSeenAt: Math.max(nowMs, current?.lastSeenAt || 0), sessionExpiresAtMs: expires };
}
export async function persistLoginSession({ transact, track, input }) {
  // Await both operations even when persistence fails; tracking remains best effort.
  const [session] = await Promise.allSettled([
    Promise.resolve().then(() => transact(current => sessionRecord(current, input))),
    Promise.resolve().then(track)
  ]);
  if (session.status === 'rejected') throw session.reason;
  return session.value;
}
