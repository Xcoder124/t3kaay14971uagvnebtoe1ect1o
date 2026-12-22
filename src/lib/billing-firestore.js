import { createInstrumentedBillingStore } from './entitlement-guard.js';
// E-Boto Production Firestore Transactional Adapter for Billing (PAY-ENG-FINAL-001)
// Implements real Firestore REST optimistic concurrency (currentDocument preconditions: exists / updateTime),
// bounded conflict retries, and indexed structured queries (never full-collection scans on hot paths).

import {
  buildDeleteWrite,
  buildSetWrite,
  firestoreCommit,
  firestoreGet,
  firestoreRunQuery,
} from './firebase.js';

export const DEFAULT_TX_MAX_RETRIES = 4;

/**
 * Wraps the existing Firestore REST helpers into a transactional store interface
 * compatible with the hardened billing service and recovery worker.
 */
const observer = Symbol.for('eboto.billing.persistence');
export function billingContext(env, observe = () => {}) {
  return Object.create(env, { [observer]: { value: observe } });
}

export function createFirestoreBillingStore(env, { maxRetries = DEFAULT_TX_MAX_RETRIES, instrument = true, onMetric } = {}) {
  const counters = {
    logicalReads: 0, logicalWrites: 0, pendingReads: 0, readRequests: 0, documentsReturned: 0,
    queryRequests: 0, queryDocuments: 0, queuedMutations: 0, coalescedMutations: 0,
    commitRequests: 0, submittedMutations: 0, confirmedMutations: 0, rejectedMutations: 0,
    abandonedMutations: 0, ambiguousMutations: 0, ambiguousCommits: 0,
    retryReadRequests: 0, retryCommitRequests: 0, retrySubmittedMutations: 0,
  };
  function count(name, n = 1) {
    if (!instrument) return;
    counters[name] += n;
    try { onMetric?.(name, n)?.catch?.(() => {}); } catch {}
  }
  const scoped = instrument ? billingContext(env, count) : env;
  const pathOf = (collection, id) => `${collection}/${id}`;

  async function get(collection, id) {
    count("logicalReads");
    return firestoreGet(scoped, pathOf(collection, id));
  }

  async function set(collection, id, data, { merge = false, currentDocument = null } = {}) {
    count("logicalWrites");
    await firestoreCommit(scoped, [buildSetWrite(env, pathOf(collection, id), data, { merge, currentDocument })]);
    return data;
  }

  async function remove(collection, id, { currentDocument = null } = {}) {
    count("logicalWrites");
    await firestoreCommit(scoped, [buildDeleteWrite(env, pathOf(collection, id), currentDocument)]);
  }

  async function queryIndexed(collection, { where = [], orderBy = [], limit = 50, startAfter = null, startAfterDocument = null } = {}) {
    return firestoreRunQuery(scoped, collection, {
      where,
      orderBy: orderBy.map(o => {
        const [field, dir] = Array.isArray(o) ? o : [o.field, o.direction];
        return [field, ({ asc: 'ASCENDING', desc: 'DESCENDING' })[String(dir).toLowerCase()] || dir];
      }),
      limit,
      startAfter,
      startAfterDocument,
    });
  }

  /**
   * Executes a read-modify-write transaction using Firestore REST preconditions.
   * Every document read inside `fn` records its server `updateTime` (or `exists: false`).
   * On commit conflict (409/412/ABORTED/FAILED_PRECONDITION), retries from scratch cleanly.
   */
  async function runTransaction(fn) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const readSnapshots = new Map(); // path -> { exists, updateTime }
      const pendingWrites = new Map(); // path -> { type, data, merge }

      let submitted = 0, rejected = 0;
      const context = billingContext(env, (name, n) => {
        count(name, n);
        if (name === 'rejectedMutations') rejected += n;
        if (name === 'submittedMutations') submitted += n;
        if (attempt && ['readRequests','commitRequests','submittedMutations'].includes(name)) {
          count('retry' + name[0].toUpperCase() + name.slice(1), n);
        }
      });
      function stage(p, write) {
        count('logicalWrites');
        count('queuedMutations');
        if (pendingWrites.has(p)) count('coalescedMutations');
        pendingWrites.set(p, write);
      }
      const tx = {
        async get(collection, id) {
          const p = pathOf(collection, id);
          count("logicalReads");
          if (pendingWrites.has(p)) {
            count("pendingReads");
            const w = pendingWrites.get(p);
            if (w.type === 'delete') return null;
            const snapshot = readSnapshots.get(p);
            return structuredClone(w.merge && snapshot?.doc ? { ...snapshot.doc, ...w.data } : w.data);
          }
          const raw = await firestoreGet(context, p, { raw: true });
          if (!raw) {
            readSnapshots.set(p, { exists: false, updateTime: null });
            return null;
          }
          const doc = decodeFirestoreRaw(raw);
          readSnapshots.set(p, { exists: true, updateTime: raw.updateTime || null, doc });
          return doc ? structuredClone(doc) : null;
        },
        async set(collection, id, data, { merge = false } = {}) {
          const p = pathOf(collection, id);
          const prev = pendingWrites.get(p);
          const patch = structuredClone(data);
          stage(p, {
            type: 'set',
            data: merge && prev?.type === 'set' ? { ...prev.data, ...patch } : patch,
            merge: merge && (!prev || prev.merge === true),
          });
        },
        async delete(collection, id) {
          const p = pathOf(collection, id);
          stage(p, { type: 'delete' });
        },
      };

      try {
        const result = await fn(tx);
        if (pendingWrites.size === 0) return result;

        const writes = [];
        for (const [p, w] of pendingWrites.entries()) {
          const snap = readSnapshots.get(p);
          let currentDocument = null;
          if (snap) {
            currentDocument = snap.exists && snap.updateTime
              ? { updateTime: snap.updateTime }
              : { exists: false };
          }
          if (w.type === 'delete') {
            writes.push(buildDeleteWrite(env, p, currentDocument));
          } else {
            writes.push(buildSetWrite(env, p, w.data, { merge: w.merge, currentDocument }));
          }
        }

        if (writes.length > 400) throw new Error('BILLING_ATOMIC_BATCH_TOO_LARGE');
        await firestoreCommit(context, writes);
        return result;
      } catch (err) {
        lastErr = err;
        const conflict = rejected &&
          ['ABORTED','FAILED_PRECONDITION','ALREADY_EXISTS','409','412'].includes(String(err?.status));
        if (!conflict || attempt >= maxRetries) throw err;
      } finally {
        if (!submitted && pendingWrites.size) count('abandonedMutations', pendingWrites.size);
      }
    }
    throw lastErr;
  }

  const raw = { get, set, delete: remove, queryIndexed, runTransaction };
  if (!instrument) return raw;
  return createInstrumentedBillingStore(raw, counters);
}

function decodeFirestoreRawValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeFirestoreRawValue);
  if ('mapValue' in v) return decodeFirestoreRaw({ fields: v.mapValue.fields || {} });
  return null;
}

export function decodeFirestoreRaw(raw) {
  if (!raw?.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(raw.fields)) {
    out[k] = decodeFirestoreRawValue(v);
  }
  return out;
}

/**
 * In-memory transactional store for deterministic local unit/concurrency/fault-injection testing.
 * Mirrors Firestore's exact precondition semantics (exists: false / updateTime conflict rejection).
 */
export function createInMemoryTransactionalStore() {
  const cols = new Map(); // col -> Map(id -> { version, data })
  let seq = 0;

  function ensureCol(name) {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  }

  async function get(col, id) {
    const entry = cols.get(col)?.get(id);
    return entry ? structuredClone(entry.data) : null;
  }

  async function set(col, id, data) {
    ensureCol(col).set(id, { version: String(++seq), data: structuredClone(data) });
    return data;
  }

  async function remove(col, id) {
    cols.get(col)?.delete(id);
  }

  async function queryIndexed(col, { where = [], orderBy = [], limit = 50, startAfter = null } = {}) {
    const map = cols.get(col);
    if (!map) return [];
    let rows = Array.from(map.values()).map((e) => structuredClone(e.data));
    for (const clause of where) {
      const [field, op, val] = Array.isArray(clause) ? clause : [clause.field, clause.op, clause.value];
      rows = rows.filter((r) => {
        const rv = r?.[field];
        if (op === '==' || op === 'EQUAL') return rv === val;
        if (op === '!=' || op === 'NOT_EQUAL') return rv !== val;
        if (op === '<' || op === 'LESS_THAN') return rv < val;
        if (op === '<=' || op === 'LESS_THAN_OR_EQUAL') return rv <= val;
        if (op === '>' || op === 'GREATER_THAN') return rv > val;
        if (op === '>=' || op === 'GREATER_THAN_OR_EQUAL') return rv >= val;
        return false;
      });
    }
    if (orderBy.length > 0) {
      const [field, dir] = Array.isArray(orderBy[0]) ? orderBy[0] : [orderBy[0].field, orderBy[0].direction];
      const mult = String(dir || 'ASCENDING').toUpperCase() === 'DESCENDING' ? -1 : 1;
      rows.sort((a, b) => (a?.[field] < b?.[field] ? -1 : a?.[field] > b?.[field] ? 1 : 0) * mult);
    }
    if (startAfter && startAfter.length > 0) {
      const field = orderBy[0] ? (Array.isArray(orderBy[0]) ? orderBy[0][0] : orderBy[0].field) : null;
      if (field) rows = rows.filter((r) => r?.[field] > startAfter[0]);
    }
    return rows.slice(0, limit);
  }

  async function runTransaction(fn, maxRetries = 8) {
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const reads = new Map(); // `${col}/${id}` -> version | null
      const writes = new Map();

      const tx = {
        async get(col, id) {
          const k = `${col}/${id}`;
          if (writes.has(k)) {
            const w = writes.get(k);
            return w.type === 'delete' ? null : structuredClone(w.data);
          }
          const entry = cols.get(col)?.get(id);
          reads.set(k, entry ? entry.version : null);
          return entry ? structuredClone(entry.data) : null;
        },
        async set(col, id, data) {
          writes.set(`${col}/${id}`, { type: 'set', col, id, data: structuredClone(data) });
        },
        async delete(col, id) {
          writes.set(`${col}/${id}`, { type: 'delete', col, id });
        },
      };

      const result = await fn(tx);
      // Verify optimistic concurrency preconditions atomically
      let conflict = false;
      for (const [k, expectedVer] of reads.entries()) {
        const slash = k.indexOf('/');
        const col = k.slice(0, slash);
        const id = k.slice(slash + 1);
        const curVer = cols.get(col)?.get(id)?.version ?? null;
        if (curVer !== expectedVer) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        lastErr = new Error('TRANSACTION_CONFLICT');
        lastErr.status = 'ABORTED';
        if (attempt >= maxRetries) throw lastErr;
        continue;
      }
      for (const w of writes.values()) {
        if (w.type === 'delete') cols.get(w.col)?.delete(w.id);
        else ensureCol(w.col).set(w.id, { version: String(++seq), data: structuredClone(w.data) });
      }
      return result;
    }
    throw lastErr;
  }

  return { get, set, delete: remove, queryIndexed, runTransaction, _dump: () => cols };
}
