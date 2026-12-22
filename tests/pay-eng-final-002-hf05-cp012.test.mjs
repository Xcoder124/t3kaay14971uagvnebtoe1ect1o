import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("CP012-01 (RC5-003): firestore.indexes.json declares all 4 composite indexes for capacity_reservations due-only queries", () => {
  const raw = fs.readFileSync(path.join(ROOT, "firestore.indexes.json"), "utf8");
  const parsed = JSON.parse(raw);
  assert.ok(Array.isArray(parsed.indexes), "indexes must be an array");
  assert.equal(parsed.indexes.length, 14, "expected 14 total composite indexes (10 baseline + 4 capacity_reservations)");

  const required = [
    ["billing_sandbox_capacity_reservations", ["state:ASCENDING", "nextRetryAtMs:ASCENDING"]],
    ["billing_sandbox_capacity_reservations", ["state:ASCENDING", "expiresAtMs:ASCENDING"]],
    ["billing_live_capacity_reservations", ["state:ASCENDING", "nextRetryAtMs:ASCENDING"]],
    ["billing_live_capacity_reservations", ["state:ASCENDING", "expiresAtMs:ASCENDING"]],
  ];

  for (const [collectionGroup, expectedFields] of required) {
    const found = parsed.indexes.some((idx) => {
      if (idx.collectionGroup !== collectionGroup) return false;
      if (idx.queryScope !== "COLLECTION") return false;
      const got = (idx.fields || []).map((f) => `${f.fieldPath}:${f.order}`);
      return got.length === expectedFields.length && got.every((v, i) => v === expectedFields[i]);
    });
    assert.ok(found, `missing composite index for ${collectionGroup} (${expectedFields.join(", ")})`);
  }
});

test("CP012-02 (RC5-004): createFirestoreBillingStore wraps production adapter with createInstrumentedBillingStore and exposes .metrics()", async () => {
  const src = fs.readFileSync(path.join(ROOT, "src/lib/billing-firestore.js"), "utf8");
  assert.match(
    src,
    /import\s*\{\s*createInstrumentedBillingStore\s*\}\s*from\s*['"]\.\/entitlement-guard\.js['"]/,
    "billing-firestore.js must import createInstrumentedBillingStore"
  );
  assert.match(
    src,
    /const raw = \{ get, set, delete: remove, queryIndexed, runTransaction \};[\s\S]*return createInstrumentedBillingStore\(raw, counters\)/,
    "createFirestoreBillingStore must return createInstrumentedBillingStore-wrapped store"
  );

  const { createFirestoreBillingStore } = await import("../src/lib/billing-firestore.js");
  const store = createFirestoreBillingStore({
    FIREBASE_PROJECT_ID: "eboto-test-offline",
    FIREBASE_SERVICE_ACCOUNT_JSON: "",
  });
  assert.equal(typeof store.get, "function");
  assert.equal(typeof store.set, "function");
  assert.equal(typeof store.delete, "function");
  assert.equal(typeof store.queryIndexed, "function");
  assert.equal(typeof store.runTransaction, "function");
  assert.equal(typeof store.metrics, "function");
  assert.equal(typeof store.resetMetrics, "function");

  const snap = store.metrics();
  assert.equal(snap.reads, 0);
  assert.equal(snap.writes, 0);
  assert.equal(snap.committedWrites, 0);
  assert.equal(snap.abortedWrites, 0);
  assert.equal(snap.deletes, 0);
  assert.equal(snap.queries, 0);
  assert.equal(snap.returnedDocs, 0);
  assert.equal(snap.txAttempts, 0);
  assert.equal(snap.txRetries, 0);
});

test("CP012-03-RETIRED (HF06-B): Unauthorized RC6 nameKey lookup & 409 ambiguity assertion retired; RC5 voter lookup behavior restored", () => {
  // Per HF06-B / SCOPE-R01, the RC6 modification to POST /admin/voters/add was an unauthorized
  // election architecture change. Original RC5 behavior is restored verbatim and verified below.
  const src = fs.readFileSync(path.join(ROOT, "src/routes/voters.js"), "utf8");
  const startIdx = src.indexOf('"/admin/voters/add"');
  assert.ok(startIdx > -1, "POST /admin/voters/add route must exist");
  const routeSlice = src.slice(startIdx, startIdx + 3500);

  assert.equal(
    routeSlice.includes('firestoreList(c.env, "voters")'),
    true,
    "Restored RC5 POST /admin/voters/add must retain original firestoreList(c.env, 'voters') lookup"
  );
  assert.equal(
    routeSlice.includes("AMBIGUOUS_VOTER_IDENTITY_REQUIRES_DISAMBIGUATION"),
    false,
    "Unauthorized RC6 AMBIGUOUS_VOTER_IDENTITY_REQUIRES_DISAMBIGUATION code must be removed"
  );
});

test("CP012-04: Retired /ai/* routes remain cleanly stripped and return 410 AI_CHECKS_RETIRED", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/routes/ai.js"), "utf8");
  assert.match(src, /AI_CHECKS_RETIRED/);
  assert.equal(/billing-firestore|entitlement-guard|reserveCapacity|commitCapacity/i.test(src), false);
});

test("CP012-05: Safe defaults preserved (wrangler.toml absent, audit mode, no live billing activation)", () => {
  assert.equal(fs.existsSync(path.join(ROOT, "wrangler.toml")), false, "wrangler.toml must remain absent");
  const wranglerEx = fs.readFileSync(path.join(ROOT, "wrangler.example.toml"), "utf8");
  assert.match(wranglerEx, /BILLING_ENFORCEMENT_MODE\s*=\s*"audit"/);
  assert.equal(/BILLING_LIVE_ENABLED\s*=\s*"?true"?/i.test(wranglerEx), false);
});
