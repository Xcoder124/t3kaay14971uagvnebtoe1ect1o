export { AuthState } from "./lib/auth-state.js";
import { requireElectionScope } from "./lib/election-scope.js";
import {mutateQueue} from "./lib/election-queue.js";
import { cleanupExpiredReceipts } from "./lib/receipt-cleanup.js";
import { validateEnvironmentTuple } from "./lib/billing-env.js";
import { createFirestoreBillingStore } from "./lib/billing-firestore.js";
import { createBillingService } from "./lib/billing-service.js";
import { handleBillingQueueBatch } from "./lib/billing-queue.js";
import { runRecoverySweep, runIncrementalReconciliation, runCapacityReconciliationSweep } from "./lib/billing-reconciliation.js";
import { findPaddleOrder, listPaddleAdjustments, paddleApiRequest } from "./lib/billing-core.js";
import { withOAuthContext } from "./lib/firebase.js";
import { withReadTelemetry, logReadTelemetry } from "./lib/read-telemetry.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerCandidateRoutes } from "./routes/candidates.js";
import { registerVoterRoutes } from "./routes/voters.js";
import { registerVotingRoutes } from "./routes/voting.js";
import { registerAdviserRoutes } from "./routes/advisers.js";
import { registerBackupRoutes } from "./routes/backups.js";
import { registerAiRoutes } from "./routes/ai.js";
import { registerDiagnosticsRoutes, recordWorkerTelemetry } from "./routes/diagnostics.js";
import { registerWhitelistRoutes } from "./routes/whitelist.js";
import { getQrKeyring, registerQrRoutes } from "./routes/qr.js";
import { invalidate, runWithRouteContext } from "./lib/cache.js";
import { getUnifiedConfig, repairLifecycleProjection, ensureScheduledClosure } from "./routes/settings.js";
import {
  buildDeleteWrite,
  buildSetWrite,
  firestoreCommit,
  firestoreRunQuery
} from "./lib/firebase.js";

const app = new Hono();
import { telemetryRoute } from "./lib/telemetry-routes.js";

app.use("*", async (c, next) => {
  const start = Date.now();
  await withReadTelemetry(async (meter) => {
    try { await runWithRouteContext(telemetryRoute(c.req.method,c.req.path), () => withOAuthContext(() => next())); }
    finally {
      const route = telemetryRoute(c.req.method, c.req.path);
      logReadTelemetry(meter, c.req.method, route, c.res?.status || 500, start);
    }
  });
  recordWorkerTelemetry(telemetryRoute(c.req.method,c.req.path), c.res?.status || 200, Date.now() - start);
});

app.use("*", secureHeaders());
app.use("*", async (c, next) => {
  const envOrigins = String(c.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const isProd = c.env.NODE_ENV === "production" || c.env.ENVIRONMENT === "production";
  const devDefaults = ["http://127.0.0.1:5500", "http://localhost:3000", "http://localhost:5500"];
  const allowed = Array.from(new Set(isProd ? envOrigins : [...devDefaults, ...envOrigins]));

  return cors({
    origin: (origin) => {
      if (!origin) return "*";
      const clean = origin.trim();
      if (allowed.includes("*") || allowed.includes(clean)) return clean;
      if (!isProd && allowed.length === 0) return clean;
      return "";
    },
    credentials: true,
    exposeHeaders: ["X-Election-Id", "X-Candidate-Version"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-CSRF-Token",
      "x-csrf-token",
      "X-Admin-Key",
      "X-Reauth-Token",
      "x-tsf-Client-Surface",
      "x-tsf-Device-Class",
      "x-tsf-PC-Device-ID",
      "x-submit-token"
    ]
  })(c, next);
});

// Any admin mutation (or whitelist activation) drops this isolate's short-TTL caches so the admin sees
// their own change instantly; other isolates catch up within <=20s.
app.use("*", async (c, next) => {
  await next();
  const m = c.req.method;
  if (c.get("cost02SelectiveInvalidation") === true) return;
  if (m !== "GET" && m !== "OPTIONS" && m !== "HEAD" && (c.req.path.startsWith("/admin") || c.req.path.startsWith("/activate"))) {
    invalidate();
  }
});

registerAuthRoutes(app);
registerBillingRoutes(app);
registerSettingsRoutes(app);
registerWhitelistRoutes(app);
registerQrRoutes(app);
registerCandidateRoutes(app);
registerVoterRoutes(app);
registerVotingRoutes(app);
registerAdviserRoutes(app);
registerBackupRoutes(app);
// AI Checks retired: reject before any AI handler or external provider call.
app.use("/ai/*", async c => c.json({code:"AI_CHECKS_RETIRED",error:"AI Checks are no longer available."},410));
registerAiRoutes(app);
registerDiagnosticsRoutes(app);

app.onError((err, c) => {
  if (err?.code === "FIRST_SETUP_REQUIRED") return c.json({ code: err.code, error: err.message }, 409);
  console.error("[WORKER ERROR]", c.req.method, c.req.path, err?.message);
  if (err?.code === "QUOTA_EXCEEDED" || /quota\s*exceeded|resource_exhausted/i.test(String(err?.message || ""))) {
    return c.json({
      error: "Database daily quota reached. Service will resume after the 4:00 PM PHT quota reset.",
      code: "QUOTA_EXCEEDED",
      quotaExceeded: true
    }, 503);
  }
  return c.json({ error: "Internal server error" }, 500);
});

// Cron fires every 15 minutes. Heavy scans only run while an election is live; once per day (03:00 UTC slot)
// a light housekeeping pass runs regardless.
async function runScheduledCleanup(env, scheduledTime = Date.now()) {
  const now = Date.now();
  const d = new Date(scheduledTime);
  const isDailySlot = d.getUTCHours() === 3 && d.getUTCMinutes() < 15;

  // Billing durable recovery sweep (every 15m) & incremental reconciliation (daily 03:00 UTC)
  try {
    const billingEnv = validateEnvironmentTuple(env);
    if (billingEnv.ok) {
      const store = createFirestoreBillingStore(env);
      const provider = {
        getTransaction: (txId) => paddleApiRequest(env, `/transactions/${txId}?include=address`, { timeoutMs: 6000 }),
        listAdjustments: (txId) => listPaddleAdjustments(env, txId),
        findTransactionByOrderId: orderId => findPaddleOrder(env, orderId)
      };
      const service = createBillingService({ store, provider, env });
      const sweep = await runRecoverySweep({
        store, provider, processInboxEvent: service.processInboxEvent,
        queue: env.BILLING_QUEUE || null, environment: billingEnv.environment,
        collectionPrefix: billingEnv.collectionPrefix, nowMs: now
      });
      console.log(JSON.stringify({ event: "billing_recovery_sweep", ...sweep }));
      const capRecon = await runCapacityReconciliationSweep({
        store,
        collectionPrefix: billingEnv.collectionPrefix,
        nowMs: now
      });
      console.log(JSON.stringify({ event: "billing_capacity_reconciliation", ...capRecon }));
      if (isDailySlot) {
        const recon = await runIncrementalReconciliation({
          store, collectionPrefix: billingEnv.collectionPrefix, nowMs: now
        });
        console.log(JSON.stringify({ event: "billing_daily_reconciliation", complete: recon.complete, entriesScanned: recon.entriesScanned, discrepancies: recon.discrepancies.length }));
      }
    }
  } catch (e) {
    console.error("[CRON] billing recovery/reconciliation error:", e?.message);
  }

  let cfg, scope;
  let configError = null;
  try {
    scope = await requireElectionScope(env);
    scope = await ensureScheduledClosure(env,scope);
    cfg = await getUnifiedConfig(env, { scope });
  } catch (e) {
    if (e?.code === "FIRST_SETUP_REQUIRED") return;
    configError = e instanceof Error ? e : new Error(String(e));
    console.error("[CRON] config read failed:", configError.message);
  }
  const op = cfg?.operational || {};
  const live = op.isLive === true;
  const queueOn = live && op.isQueue === true && env.ENABLE_SCOPED_QUEUE === "true";

  // QR keyring activation / rotation is time-based and cheap -> always run.
  try {
    await getQrKeyring(env).tick();
  } catch (e) {
    console.error("[CRON] QR keyring tick error:", e?.message);
  }

  // Receipt expiry is independent of election state.
  const receiptCleanup = await cleanupExpiredReceipts(env, now);
  console.log(JSON.stringify({ event: "receipt_cleanup", ...receiptCleanup }));

  // Keep independent QR maintenance, but do not assume an unknown election is idle.
  if (configError) throw configError;
  // Repair a failed lifecycle mirror from fresh authoritative state.
  await repairLifecycleProjection(env, scope).catch(e=>console.error("[CRON] lifecycle mirror repair failed:",e?.message));

  if (!live && !isDailySlot) return; // idle: ~1 config read + keyring tick per 15 min

  const writes = [];

  // R2 recovery mirrors use bucket lifecycle; Firestore recovery is swept above.
  const expired = await firestoreRunQuery(env, "revoked_jtis", {
    where: [{ field: "expiresAtMs", op: "LESS_THAN", value: now }],
    limit: 100
  }).catch(() => []);
  for (const doc of expired) writes.push(buildDeleteWrite(env, `revoked_jtis/${doc._docId}`));

  const activeAlerts = await firestoreRunQuery(env, "system_alerts", {
    where: [{ field: "active", op: "EQUAL", value: true }],
    limit: 100
  }).catch(() => []);
  for (const alert of activeAlerts) {
    if (alert.expiresAtMs && Number(alert.expiresAtMs) < now) {
      writes.push(buildSetWrite(env, `system_alerts/${alert._docId}`, { active: false, expiredAtMs: now }, { merge: true }));
    }
  }

  for (let i = 0; i < writes.length; i += 400) {
    await firestoreCommit(env, writes.slice(i, i + 400)).catch((e) =>
      console.error("[CRON] Cleanup commit error:", e?.message)
    );
  }

  // Expire tickets and promote waiting voters in the current election only.
  if(queueOn) for(const grade of [7,8,9,10,11,12]) {
    await mutateQueue(env,{electionId:cfg.electionId,grade,action:"sweep",now}).catch(e=>console.error("[CRON] queue sweep failed",e.message));
  }
}

export default {
  fetch: app.fetch,
  async queue(batch, env, ctx) {
    const start = Date.now();
    try {
      const billingEnv = validateEnvironmentTuple(env);
      if (!billingEnv.ok) {
        console.error(JSON.stringify({ event: "billing_queue_env_invalid" }));
        return;
      }
      const store = createFirestoreBillingStore(env);
      const provider = {
        getTransaction: (txId) => paddleApiRequest(env, `/transactions/${txId}?include=address`, { timeoutMs: 6000 }),
        listAdjustments: (txId) => listPaddleAdjustments(env, txId),
        findTransactionByOrderId: orderId => findPaddleOrder(env, orderId)
      };
      const service = createBillingService({ store, provider, env });
      const res = await handleBillingQueueBatch({
        batch,
        store,
        processInboxEvent: service.processInboxEvent,
        collectionPrefix: billingEnv.collectionPrefix,
        expectedEnvironment: billingEnv.environment,
        nowMs: Date.now(),
      });
      console.log(JSON.stringify({ event: "billing_queue_batch_processed", ...res, durationMs: Date.now() - start }));
    } catch (err) {
      console.error(JSON.stringify({ event: "billing_queue_batch_error", error: String(err?.message || "unknown").slice(0, 120) }));
      for (const msg of batch?.messages || []) msg?.retry?.();
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(withReadTelemetry(async (meter) => {
      const start = Date.now();
      let status = 200;
      try { await runWithRouteContext("_scheduled", () => withOAuthContext(() => runScheduledCleanup(env, event.scheduledTime))); }
      catch (error) { status = 500; throw error; }
      finally { logReadTelemetry(meter, "CRON", "_scheduled", status, start); }
    }));
  }
};
