import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { createInstrumentedBillingStore } = await import("../src/lib/entitlement-guard.js");

function createRecordingBaseStore() {
  const docs = new Map();
  const calls = [];
  let failTxFirstAttempt = false;
  let throwOnSet = false;

  const key = (col, id) => `${col}/${id}`;
  return {
    docs,
    calls,
    setFailTxFirstAttempt(v) { failTxFirstAttempt = v; },
    setThrowOnSet(v) { throwOnSet = v; },
    async get(col, id, opts) {
      calls.push({ op: "get", col, id, opts });
      return docs.has(key(col, id)) ? structuredClone(docs.get(key(col, id))) : null;
    },
    async set(col, id, data, opts) {
      calls.push({ op: "set", col, id, data: structuredClone(data), opts });
      if (throwOnSet) throw new Error("SIMULATED_SET_FAILURE");
      if (opts?.merge && docs.has(key(col, id))) {
        docs.set(key(col, id), { ...docs.get(key(col, id)), ...structuredClone(data) });
      } else {
        docs.set(key(col, id), structuredClone(data));
      }
      return { ok: true, merged: Boolean(opts?.merge), precondition: opts?.currentDocument || null };
    },
    async delete(col, id, opts) {
      calls.push({ op: "delete", col, id, opts });
      docs.delete(key(col, id));
      return { deleted: true };
    },
    async queryIndexed(col, opts, extra) {
      calls.push({ op: "queryIndexed", col, opts, extra });
      return [{ id: "r1" }, { id: "r2" }];
    },
    async runTransaction(fn, txOpts) {
      calls.push({ op: "runTransaction", txOpts });
      let attempts = 0;
      while (attempts < 2) {
        attempts++;
        const staged = new Map();
        const tx = {
          async get(c, id, opts) {
            calls.push({ op: "tx.get", col: c, id, opts });
            return docs.has(key(c, id)) ? structuredClone(docs.get(key(c, id))) : null;
          },
          async set(c, id, d, opts) {
            calls.push({ op: "tx.set", col: c, id, data: structuredClone(d), opts });
            staged.set(key(c, id), { data: structuredClone(d), opts });
            return { staged: true, merged: Boolean(opts?.merge) };
          },
          async delete(c, id, opts) {
            calls.push({ op: "tx.delete", col: c, id, opts });
            staged.set(key(c, id), { delete: true });
          },
        };
        const out = await fn(tx);
        if (failTxFirstAttempt && attempts === 1) {
          continue; // simulate optimistic concurrency retry
        }
        for (const [k, entry] of staged.entries()) {
          if (entry.delete) docs.delete(k);
          else if (entry.opts?.merge && docs.has(k)) {
            docs.set(k, { ...docs.get(k), ...entry.data });
          } else {
            docs.set(k, entry.data);
          }
        }
        return out;
      }
      throw new Error("TX_EXHAUSTED");
    },
  };
}

test("METER-T01: set() preserves { merge: true } option and merges instead of replacing", async () => {
  const base = createRecordingBaseStore();
  const store = createInstrumentedBillingStore(base);
  await store.set("billing_sandbox_orders", "ord_1", { a: 1, b: 2 });
  const res = await store.set("billing_sandbox_orders", "ord_1", { b: 99, c: 3 }, { merge: true });

  assert.deepEqual(res, { ok: true, merged: true, precondition: null });
  assert.deepEqual(base.docs.get("billing_sandbox_orders/ord_1"), { a: 1, b: 99, c: 3 });
  assert.equal(base.calls[1].opts.merge, true);
  assert.equal(store.metrics().writes, 2);
  assert.equal(store.metrics().committedWrites, 2);
});

test("METER-T02 & METER-T03: replacement writes and write preconditions forwarded verbatim", async () => {
  const base = createRecordingBaseStore();
  const store = createInstrumentedBillingStore(base);
  const precond = { currentDocument: { updateTime: "2026-12-22T00:00:00Z" }, merge: false };
  const res = await store.set("billing_sandbox_orders", "ord_2", { x: 42 }, precond);

  assert.deepEqual(base.calls[0].opts, precond);
  assert.deepEqual(res.precondition, precond.currentDocument);
});

test("METER-T04 & METER-T05: transaction options, tx.set merge options, and return values preserved", async () => {
  const base = createRecordingBaseStore();
  const store = createInstrumentedBillingStore(base);
  await store.set("billing_sandbox_entitlements", "ent_1", { plan: "pro", consumed: 10 });

  const txOpts = { maxAttempts: 5 };
  const txReturn = await store.runTransaction(async (tx) => {
    const cur = await tx.get("billing_sandbox_entitlements", "ent_1", { readTime: "t0" });
    assert.equal(cur.consumed, 10);
    await tx.set("billing_sandbox_entitlements", "ent_1", { consumed: 15 }, { merge: true });
    return { updatedTo: 15 };
  }, txOpts);

  assert.deepEqual(txReturn, { updatedTo: 15 });
  assert.deepEqual(base.docs.get("billing_sandbox_entitlements/ent_1"), { plan: "pro", consumed: 15 });
  const txCall = base.calls.find((c) => c.op === "runTransaction");
  assert.deepEqual(txCall.txOpts, txOpts);
  const txSetCall = base.calls.find((c) => c.op === "tx.set");
  assert.equal(txSetCall.opts.merge, true);
  assert.equal(store.metrics().txAttempts, 1);
  assert.equal(store.metrics().txRetries, 0);
  assert.equal(store.metrics().committedWrites, 2); // 1 top-level + 1 tx write
});

test("METER-T06 & METER-T07: error propagation and aborted write classification", async () => {
  const base = createRecordingBaseStore();
  const store = createInstrumentedBillingStore(base);
  base.setThrowOnSet(true);

  await assert.rejects(
    () => store.set("billing_sandbox_orders", "ord_err", { a: 1 }, { merge: true }),
    /SIMULATED_SET_FAILURE/
  );
  assert.equal(store.metrics().writes, 1);
  assert.equal(store.metrics().committedWrites, 0);

  base.setThrowOnSet(false);
  await assert.rejects(
    () => store.runTransaction(async (tx) => {
      await tx.set("billing_sandbox_orders", "ord_tx_err", { a: 1 });
      throw new Error("SIMULATED_TX_BODY_ABORT");
    }),
    /SIMULATED_TX_BODY_ABORT/
  );
  const snap = store.metrics();
  assert.equal(snap.abortedWrites, 1);
  assert.equal(snap.committedWrites, 0);
});

test("METER-T08: transaction retry increments txRetries and separates abortedWrites from committedWrites", async () => {
  const base = createRecordingBaseStore();
  base.setFailTxFirstAttempt(true);
  const store = createInstrumentedBillingStore(base);

  await store.runTransaction(async (tx) => {
    await tx.set("billing_sandbox_orders", "ord_retry", { ok: true }, { merge: true });
  });

  const snap = store.metrics();
  assert.equal(snap.txAttempts, 2); // one initial callback plus one retry
  assert.equal(snap.txRetries, 1);
  assert.equal(snap.writes, 2);          // submitted across 2 attempts
  assert.equal(snap.abortedWrites, 1);   // 1st attempt rolled back
  assert.equal(snap.committedWrites, 1); // 2nd attempt committed
});

test("METER-T09 & METER-T10: queryIndexed forwards options, avoids duplicate counts, and stores no PII/secrets in metrics()", async () => {
  const base = createRecordingBaseStore();
  const store = createInstrumentedBillingStore(base);
  const res = await store.queryIndexed("billing_sandbox_capacity_reservations", { limit: 10 }, { trace: true });

  assert.equal(res.length, 2);
  assert.deepEqual(base.calls[0].opts, { limit: 10 });
  assert.deepEqual(base.calls[0].extra, { trace: true });

  const snap = store.metrics();
  assert.deepEqual(Object.keys(snap).sort(), [
    "abortedWrites",
    "committedWrites",
    "deletes",
    "queries",
    "reads",
    "returnedDocs",
    "txAttempts",
    "txRetries",
    "writes",
  ]);
  assert.equal(snap.queries, 1);
  assert.equal(snap.returnedDocs, 2);
  assert.equal(snap.reads, 2);
});

test("SCOPE-T01..T08: Protected election voters.js preserves RC5 lookup & legitimate payment capacity integration", () => {
  const voters = fs.readFileSync(path.join(ROOT, "src/routes/voters.js"), "utf8");
  assert.equal(voters.includes("AMBIGUOUS_VOTER_IDENTITY_REQUIRES_DISAMBIGUATION"), false);
  assert.equal(voters.includes("voter_name_locks"), false);
  assert.equal(voters.includes("finalizeVoterCapacityLifecycle"), true);
  assert.equal(voters.includes("markReservationReconciliationRequired"), true);
  assert.equal(voters.includes("evaluateCapacityPolicy"), true);
});
