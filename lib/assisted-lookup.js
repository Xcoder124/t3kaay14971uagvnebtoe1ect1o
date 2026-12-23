// Preserve fingerprint precedence; never cache authorization or speculate on writes.
export async function lookupAssistedDevice(fingerprints, {read, active, parallel = false}) {
  const ids = [...new Set(fingerprints)];
  const load = async id => { try { return await read(id); } catch { return null; } };
  const records = parallel && ids.length > 1 ? await Promise.all(ids.map(load)) : null;
  for (let i = 0; i < ids.length; i++) {
    const data = records ? records[i] : await load(ids[i]);
    const expiresAtMs = data ? active(data) : null;
    if (expiresAtMs) return {id: ids[i], data, expiresAtMs};
  }
  return null;
}
