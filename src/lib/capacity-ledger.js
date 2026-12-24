// Per-license capacity ledger, stored ON the license document so one transaction covers it.
// Entries are keyed by extension id, so replays overwrite instead of adding.
export const MAX_COMMERCIAL_CAPACITY = 15000; // carried over from ACL-001

const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const whole = (n) => (Number.isSafeInteger(n) && n > 0 ? n : fail('CAPACITY_QUANTITY_INVALID'));

function read(license, base) {
  whole(base);
  const hasHistory = Number(license.effectiveCapacity ?? base) !== base || license.appliedExtensionIds?.length;
  if (!license.capacityLedger && hasHistory) fail('CAPACITY_BACKFILL_REQUIRED');
  return { ...license.capacityLedger };
}

function totals(base, ledger, pending) {
  let eligible = 0, held = 0;
  for (const e of Object.values(ledger)) e.eligible ? (eligible += whole(e.qty)) : (held += whole(e.qty));
  const reserved = pending ? whole(pending.qty) : 0;
  const committed = base + eligible + held + reserved;
  if (committed > MAX_COMMERCIAL_CAPACITY) fail('CAPACITY_CEILING_EXCEEDED');
  const ids = Object.keys(ledger).filter((id) => ledger[id].eligible).sort();
  return {
    capacityLedger: ledger, pendingExtension: pending || null,
    baseCapacity: base, additionalCapacity: eligible, effectiveCapacity: base + eligible,
    maxRegisteredVoters: base + eligible, maximumRegisteredVoters: base + eligible,
    restrictedCapacity: held, reservedCapacity: reserved, committedCapacity: committed,
    appliedExtensionIds: ids, capacityExtensionCount: ids.length,
  };
}

/** One unresolved extension purchase per license. No time-based release. */
export function reserveExtension(license, { base, orderId, qty }) {
  const ledger = read(license, base);
  if (license.pendingExtension && license.pendingExtension.orderId !== orderId) fail('EXTENSION_PURCHASE_PENDING');
  return totals(base, ledger, { orderId, qty: whole(qty) });
}

/** status: eligibility of this extension. Restricted extensions stay committed. */
export function applyExtension(license, { base, extensionId, qty, status, canceled = false }) {
  const ledger = read(license, base);
  if (status !== 'pending' || ledger[extensionId]) ledger[extensionId] = { qty: whole(qty), eligible: status === 'eligible' };
  let pending = license.pendingExtension;
  if (pending?.orderId === extensionId && (ledger[extensionId] || canceled)) pending = null;
  return totals(base, ledger, pending);
}
