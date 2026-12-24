// Bounded capacity aggregate on the license. Each extension record holds its own
// contribution, so a transition needs one record and one license, never the history.
export const MAX_COMMERCIAL_CAPACITY = 15000; // carried over from ACL-001
export const AGGREGATE_VERSION = 1;

const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const int = (n, min = 1) => (Number.isSafeInteger(n) && n >= min ? n : fail('CAPACITY_QUANTITY_INVALID'));
const STATUSES = ['pending', 'eligible', 'under_review', 'suspended', 'revoked'];

function read(license, base) {
  int(base);
  if (license.baseCapacity != null && license.baseCapacity !== base) fail('CAPACITY_BASE_CHANGED');
  if (license.capacityAggregateVersion !== AGGREGATE_VERSION) {
    if (license.capacityLedger || license.appliedExtensionIds?.length || Number(license.effectiveCapacity ?? base) !== base) fail('CAPACITY_BACKFILL_REQUIRED');
    return { E: 0, H: 0, pending: null, version: 0 };
  }
  const E = int(license.additionalCapacity, 0);
  const H = int(license.restrictedCapacity, 0);
  const pending = license.pendingExtension || null;
  const R = pending ? int(pending.qty) : 0;
  const version = int(license.capacityVersion, 0);
  // Fail closed on corrupted or contradictory aggregate fields.
  if (license.reservedCapacity != null && license.reservedCapacity !== R) fail('CAPACITY_AGGREGATE_CORRUPTED');
  if (license.effectiveCapacity != null && license.effectiveCapacity !== base + E) fail('CAPACITY_AGGREGATE_CORRUPTED');
  if (license.committedCapacity != null && license.committedCapacity !== base + E + H + R) fail('CAPACITY_AGGREGATE_CORRUPTED');
  if (license.maxRegisteredVoters != null && license.maxRegisteredVoters !== base + E) fail('CAPACITY_AGGREGATE_CORRUPTED');
  if (license.maximumRegisteredVoters != null && license.maximumRegisteredVoters !== base + E) fail('CAPACITY_AGGREGATE_CORRUPTED');
  if (base + E + H + R > MAX_COMMERCIAL_CAPACITY) fail('CAPACITY_CEILING_EXCEEDED');
  return { E, H, pending, version };
}

/** Read-only integrity-checked view of the bounded capacity aggregate. */
export function readAggregate(license, base) {
  const a = read(license, base);
  const R = a.pending ? int(a.pending.qty) : 0;
  return {
    baseCapacity: base,
    additionalCapacity: a.E,
    restrictedCapacity: a.H,
    reservedCapacity: R,
    effectiveCapacity: base + a.E,
    committedCapacity: base + a.E + a.H + R,
    pendingExtension: a.pending,
    capacityVersion: a.version,
    capacityAggregateVersion: AGGREGATE_VERSION,
  };
}

/** Builds a clean aggregate patch from reconstructed authoritative totals. */
export function buildAggregatePatch(base, { E = 0, H = 0, pending = null, expectedVersion = 0 }) {
  return write(base, { E: int(E, 0), H: int(H, 0), pending, version: int(expectedVersion, 0) });
}

function write(base, { E, H, pending, version }) {
  int(E, 0); int(H, 0);
  const R = pending ? int(pending.qty) : 0;
  if (base + E + H + R > MAX_COMMERCIAL_CAPACITY) fail('CAPACITY_CEILING_EXCEEDED');
  return {
    capacityAggregateVersion: AGGREGATE_VERSION, capacityVersion: version + 1, pendingExtension: pending,
    baseCapacity: base, additionalCapacity: E, restrictedCapacity: H, reservedCapacity: R,
    effectiveCapacity: base + E, committedCapacity: base + E + H + R,
    maxRegisteredVoters: base + E, maximumRegisteredVoters: base + E,
  };
}

/** Returns null for an identical replay. */
export function reserveExtension(license, { base, orderId, qty }) {
  if (!orderId) fail('RESERVATION_IDENTITY_INVALID');
  const a = read(license, base);
  if (a.pending) {
    if (a.pending.orderId !== orderId) fail('EXTENSION_PURCHASE_PENDING');
    if (a.pending.qty !== qty) fail('RESERVATION_QUANTITY_CONFLICT');
    return null;
  }
  return write(base, { ...a, pending: { orderId, qty: int(qty) } });
}

/** Only for orders proven never to have reached, or to be cancelled at, the provider. */
export function releaseReservation(license, { base, orderId }) {
  const a = read(license, base);
  return a.pending?.orderId === orderId ? write(base, { ...a, pending: null }) : null;
}

/** previous = stored extension record or null. Returns { contribution, license } or null if nothing changes. */
export function applyExtension(license, { base, previous, next, status, canceled = false }) {
  if (!STATUSES.includes(status)) fail('EXTENSION_STATUS_UNKNOWN');
  int(next.additionalCapacity);
  if (previous) {
    for (const k of ['extensionId', 'orderId', 'licenseId', 'environment', 'uid', 'institutionId', 'additionalCapacity']) {
      if (previous[k] !== next[k]) fail('EXTENSION_IDENTITY_CONFLICT');
    }
  }
  const a = read(license, base);
  const before = previous?.contribution || null;
  // A pending projection is not an authoritative change: keep what was there.
  const after = status === 'pending' ? before : status === 'eligible' ? 'eligible' : 'held';
  const own = a.pending?.orderId === next.extensionId;
  if (own && a.pending.qty !== next.additionalCapacity) fail('RESERVATION_QUANTITY_CONFLICT');
  const release = own && (after !== null || canceled);
  if (after === before && !release) return null;
  const q = next.additionalCapacity;
  const delta = (k) => q * ((after === k) - (before === k));
  return { contribution: after, license: write(base, { ...a, E: a.E + delta('eligible'), H: a.H + delta('held'), pending: release ? null : a.pending }) };
}
