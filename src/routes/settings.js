import { annualMockRecords } from "../lib/annual-mock.js";
import {runLegacyArchiveAction,LegacyArchiveError} from "../lib/legacy-test-archive.js";
import { newElectionId, startElectionBaseline, BaselineError } from "../lib/election-baseline.js";
import { publishLifecycleProjection } from "../lib/versioned-projection.js";
import { validElectionId, requireElectionScope } from "../lib/election-scope.js";
import { createFirestoreBillingStore } from "../lib/billing-firestore.js";
import { checkElectionEntitlementGate } from "../lib/entitlement-guard.js";
import { readElectionControl, buildLifecycleCommit, buildControlInitialization, commitAdministrativeMutation } from "../lib/election-control.js";
import { requireSuperAdmin, requireSuperReauth } from "../middleware/auth.js";
import { buildSetWrite, firestoreCommit, firestoreCount, firestoreGet, firestoreRunQuery, firestoreSet, rtdbGet, rtdbRemove, rtdbUpdate } from "../lib/firebase.js";
import { invalidate, memo } from "../lib/cache.js";
import { sanitizeInput, toMillis } from "../lib/crypto.js";
import * as ElectionMgmt from "../lib/election-management.js";
import { gateMockElectionToggle, logAdminAction, requireAuth, requireRole, verifyCSRF } from "../middleware/auth.js";
import { buildAssistedDeviceStatusPayload, getStrictProtocolSettings, resolveAssistedDeviceForRequest } from "./whitelist.js";

export async function getUnifiedConfig(env, { scope } = {}) {
  // Never use an unversioned cache to decide election operations. Callers that
  // already hold an authoritative scope can reuse it without another read.
  const doc = scope || await requireElectionScope(env);
  const key = `unifiedConfig:${JSON.stringify([env.FIREBASE_PROJECT_ID,doc.electionId,doc._updateTime])}`;
  return memo(key, 5000, () => loadUnifiedConfig(env, doc), {scaleWithBudget:false,allowStaleOnEmergency:false});
}

async function loadUnifiedConfig(env, scope) {
  const doc = scope || await requireElectionScope(env);
  // Firestore is authoritative. Missing legacy flags are conservative defaults;
  // never let an outdated RTDB projection authorize live voting.
  const flags = Object.fromEntries(["isLive","isPaused","isQueue","isMockElection"].map(k=>[k,doc[k]===true]));
  if (["isLive","isPaused","isQueue","isMockElection"].some(k=>typeof doc[k]!=="boolean")) flags.isLive=false;
  return ElectionMgmt.migrateLegacyConfig({ electionStatusDoc:doc, configDoc:{}, rtdbStatus:flags });
}

export async function repairLifecycleProjection(env, scope = null) {
  scope ??= await requireElectionScope(env);
  const cfg = await getUnifiedConfig(env,{scope});
  return publishLifecycleProjection(env,scope,cfg,ElectionMgmt.deriveElectionLifecycle(cfg,Date.now()));
}

// Persist scheduled closure once, with the same fences used by manual lifecycle changes.
export async function ensureScheduledClosure(env, scope, {nowMs=Date.now(), expectedElectionId, readControl=readElectionControl, commit=firestoreCommit, project=publishLifecycleProjection}={}) {
  scope ??= await requireElectionScope(env);
  if(expectedElectionId && scope.electionId!==expectedElectionId) return scope;
  const cfg=await loadUnifiedConfig(env,scope);
  const v=cfg.schedule.voting;
  if(cfg.operational.isMockElection || !(v.formallyClosed===true || (Number.isFinite(v.opensAtMs)&&Number.isFinite(v.closesAtMs)&&v.closesAtMs>v.opensAtMs&&nowMs>=v.closesAtMs))) return scope;
  // A persisted marker is only written by the guarded closure below.
  if(scope.schedule?.voting?.autoClosureCommitted===true && scope.isLive===false) return scope;
  const control=await readControl(env,scope);
  if(control.mode==='MAINTENANCE') return scope;
  const next={...cfg,configVersion:cfg.configVersion+1,operational:{...cfg.operational,isLive:false,isPaused:false,isQueue:false},schedule:{...cfg.schedule,voting:{...v,formallyClosed:true,autoClosureCommitted:true}}};
  const lifecycle=ElectionMgmt.deriveElectionLifecycle(next,nowMs);
  const writes=buildLifecycleCommit(env,scope,control,next,lifecycle,'system:scheduled-closure');
  const result=await commit(env,writes);
  invalidate('unifiedConfig'); invalidate('dashboard:');
  const updated={...scope,configVersion:next.configVersion,isLive:false,isPaused:false,isQueue:false,schedule:next.schedule,_updateTime:result[0]?.updateTime||result.commitTime};
  try { await project(env,updated,next,lifecycle); } catch(err){console.error('[CLOSURE] RTDB projection pending',err?.message);}
  return updated;
}

async function getActiveSessionCount(env,electionId) {
  const sessions = await rtdbGet(env, `activeSessionsByElection/${electionId}`).catch(() => ({}));
  if (!sessions || typeof sessions !== "object") return 0;
  const now = Date.now();
  let count = 0;
  for (const data of Object.values(sessions)) {
    const startedAt = Number(data?.startedAt || data?.createdAt || data?.lastSeenAt || now);
    if (now - startedAt <= 15 * 60 * 1000) count++;
  }
  return count;
}

async function commitLifecycle(c,scope,control,nextConfig,lifecycle){
 const u=c.get("user");
 await firestoreCommit(c.env,buildLifecycleCommit(c.env,scope,control,nextConfig,lifecycle,u?.email));
 invalidate("unifiedConfig");
 try {
   await repairLifecycleProjection(c.env);
   return true;
 }catch(err){console.error("[LIFECYCLE] RTDB mirror failed",err?.message);return false;}
}

export function registerSettingsRoutes(app) {
  app.post("/admin/election/control/initialize", requireAuth, requireSuperAdmin, verifyCSRF, async (c) => {
    const body = await c.req.json().catch(()=>({}));
    const scope = await requireElectionScope(c.env);
    if(body.electionId!==scope.electionId || body.confirmation!=="INITIALIZE ELECTION CONTROL") return c.json({error:"Explicit election confirmation required."},400);
    const current=await loadUnifiedConfig(c.env,scope);
    if(current.electionId!==scope.electionId || current.operational.isLive || current.schedule.voting.formallyClosed || ElectionMgmt.deriveElectionLifecycle(current,Date.now()).state==="VOTING_CLOSED") return c.json({error:"Control initialization requires inactive setup."},409);
    const ballots=await firestoreRunQuery(c.env,"votes",{where:[["electionId","==",scope.electionId]],limit:1});
    if(ballots.length!==0)return c.json({error:"Existing election ballots require a separate migration."},409);
    await firestoreCommit(c.env,buildControlInitialization(c.env,scope));
    return c.json({success:true,electionId:scope.electionId,mode:"SETUP"});
  });

  app.get("/settings", async (c) => {
    c.header("Cache-Control", "no-store");
    const scope = await firestoreGet(c.env, "settings/electionStatus");
    if (scope === null) return c.json({
      setupRequired: true, electionId: null, configVersion: null, serverTimeMs: Date.now(),
      isLive: false, isPaused: false, isQueue: false, isMockElection: false,
      schedule: { registration: {}, voting: {} },
      lifecycle: { state: "UNCONFIGURED", scheduleStatus: "UNCONFIGURED", canVoteNow: false, canRegisterNow: false }
    });
    if (!validElectionId(scope.electionId) || !scope._updateTime) {
      return c.json({ code: "ELECTION_SCOPE_INVALID", error: "The existing election configuration requires review." }, 409);
    }
    const [unified, strictProtocols] = await Promise.all([
      getUnifiedConfig(c.env, { scope }),
      getStrictProtocolSettings(c.env)
    ]);
    const nowMs = Date.now();
    const lifecycle = ElectionMgmt.deriveElectionLifecycle(unified, nowMs);
    c.header("Cache-Control", "no-store");
    return c.json({
      configVersion: unified.configVersion,
      electionId: unified.electionId,
      timezone: unified.timezone,
      serverTimeMs: nowMs,
      isLive: unified.operational.isLive,
      isPaused: unified.operational.isPaused,
      isQueue: unified.operational.isQueue,
      isMockElection: unified.operational.isMockElection,
      activeGrade: unified.operational.activeGrade,
      gradeSessions: unified.operational.gradeSessions,
      votingTimeLimitMinutes: unified.operational.votingTimeLimitMinutes,
      voterTimeoutMinutes: unified.operational.votingTimeLimitMinutes,
      schedule: unified.schedule,
      lifecycle,
      strictProtocols: strictProtocols || { maxDevices: 30 }
    });
  });

  app.get("/assisted-device/status", async (c) => {
    const session = await resolveAssistedDeviceForRequest(c);
    if (session) {
      return c.json(buildAssistedDeviceStatusPayload(session.data, session.expiresAtMs));
    }
    return c.json({ active: false });
  });

  app.get("/admin/election/state", requireAuth, requireRole("admin"), async (c) => {
    const config=await getUnifiedConfig(c.env);
    const [inst,activeSessionCount]=await Promise.all([firestoreGet(c.env,"settings/institutionProfile"),getActiveSessionCount(c.env,config.electionId)]);
    const nowMs = Date.now();
    const lifecycle = ElectionMgmt.deriveElectionLifecycle(config, nowMs);
    c.header("Cache-Control", "no-store");
    return c.json({
      success: true,
      serverTimeMs: nowMs,
      activeSessionCount,
      config,
      lifecycle,
      institutionProfile: inst || {}
    });
  });

  app.get("/admin/settings/institution", requireAuth, requireRole("admin"), async (c) => {
    const doc = await firestoreGet(c.env, "settings/institutionProfile");
    c.header("Cache-Control", "no-store");
    return c.json({ success: true, ...(doc || {}) });
  });

  app.post("/admin/election/first-setup", requireAuth, requireSuperAdmin, verifyCSRF, async (c) => {
    const user = c.get("user");
    if (user.roleExpiresAt && Date.now() >= Number(user.roleExpiresAt)) {
      return c.json({ error: "Administrator access has expired." }, 403);
    }
    const body = await c.req.json().catch(() => null);
    const profile = Object.fromEntries(["schoolName", "orgName", "adminName", "adminTitle", "adminEmail"].map(key =>
      [key, typeof body?.profile?.[key] === "string" ? sanitizeInput(body.profile[key]).trim() : ""]));
    if (profile.schoolName.length < 3 || profile.orgName.length < 3 || profile.adminName.length < 2 ||
        Object.values(profile).some(value => value.length > 254) ||
        (profile.adminEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.adminEmail))) {
      return c.json({ error: "Enter valid institution, organization and administrator details." }, 400);
    }
    if (c.env.BILLING_ENFORCEMENT_MODE === "enforce" && body?.entitlementOrderId) {
      const gate = await checkElectionEntitlementGate(c.env, createFirestoreBillingStore(c.env), { electionId: String(body.entitlementOrderId), action: "create", authUser: c.get("user") });
      if (!gate.allowed) return c.json({ error: "A valid election entitlement is required.", code: gate.code }, gate.status || 402);
    }
    if (await firestoreGet(c.env, "settings/electionStatus")) {
      return c.json({ code: "FIRST_SETUP_ALREADY_STARTED", error: "An election already exists. Refresh to resume setup." }, 409);
    }
    const protectedCollections = ["votes", "_meta", "election_controls", "election_baseline_archives", "published_results"];
    const [residualEvidence, profileDoc] = await Promise.all([
      Promise.all(protectedCollections.map(name => firestoreRunQuery(c.env, name, { limit: 1 }))),
      firestoreGet(c.env, "settings/institutionProfile")
    ]);
    if (residualEvidence.some(rows => rows.length) || profileDoc) {
      return c.json({ code: "FIRST_SETUP_EXISTING_DATA", error: "The election configuration is missing but existing records require review." }, 409);
    }

    const electionId = newElectionId();
    const actor = user.uid;
    const now = Date.now();
    const branding = body.branding && typeof body.branding === "object" ? body.branding : {};
    const institutionProfile = {
      profile: { ...profile, authorized: body.profile.authorized === true },
      branding, organizations: [profile.orgName],
      setupWizard: { electionId, step: "ELECTION_CONFIGURATION", _ts: now }
    };
    const create = (path, data) => buildSetWrite(c.env, path, data, { merge: false, currentDocument: { exists: false } });
    try {
      await firestoreCommit(c.env, [
        create("settings/electionStatus", {
          electionId, configVersion: 1, timezone: "Asia/Manila",
          isLive: false, isPaused: false, isQueue: false, isMockElection: false,
          gradeSessions: {}, votingTimeLimitMinutes: 15, schedule: { registration: {}, voting: {} },
          createdAtMs: now, updatedBy: actor
        }),
        create(`election_controls/${electionId}`, { electionId, schemaVersion: 1, revision: 0, mode: "SETUP" }),
        create("settings/institutionProfile", institutionProfile),
        create("aggregates/dashboard", { electionId, stats: { total: 0, voted: 0, grades: {} }, leaderboard: {} }),
        create(`admin_audit/first_setup_${electionId}`, { action: "FIRST_ELECTION_SETUP", electionId, adminId: actor, createdAtMs: now })
      ]);
    } catch (error) {
      if (["FAILED_PRECONDITION", "ALREADY_EXISTS", "ABORTED"].includes(error?.status)) {
        return c.json({ code: "FIRST_SETUP_CONFLICT", error: "Setup changed. Refresh before trying again." }, 409);
      }
      throw error;
    }
    invalidate();
    await repairLifecycleProjection(c.env).catch(() => {});
    return c.json({ success: true, electionId, institutionProfile }, 201);
  });

  app.post("/admin/settings/institution", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const scope=await requireElectionScope(c.env);
    if(body.electionId!==scope.electionId)return c.json({error:"Election changed. Refresh before saving institution settings.",code:"STALE_CONFIG"},409);
    const control=await readElectionControl(c.env,scope);
    const stored=await firestoreGet(c.env,"settings/institutionProfile");
    const current=stored||{};
    const u = c.get("user");
    const next = {
      profile: { ...(current.profile || {}), ...(body.profile || {}) },
      branding: { ...(current.branding || {}), ...(body.branding || {}) },
      organizations: Array.isArray(body.organizations) ? body.organizations : (current.organizations || []),
      mockRecords: annualMockRecords(current, body.setupWizard?.mock),
      setupWizard: body.setupWizard ? { ...(current.setupWizard?.electionId===scope.electionId?current.setupWizard:{}), ...body.setupWizard,electionId:scope.electionId } : (current.setupWizard || null),
      updatedAt: new Date().toISOString(),
      updatedBy: u?.email || u?.uid || "admin"
    };
    await commitAdministrativeMutation(c.env,scope,control,[buildSetWrite(c.env,"settings/institutionProfile",next,{currentDocument:stored?{updateTime:stored._updateTime}:{exists:false}})]);
    await logAdminAction(c, "UPDATE_INSTITUTION_PROFILE", { schoolName: next.profile?.schoolName });
    return c.json({ success: true, ...next });
  });

  app.post("/admin/system/status", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const { isLive, isPaused, isQueue, expectedConfigVersion, reason } = body;
      if (typeof isLive !== "boolean" && typeof isPaused !== "boolean" && typeof isQueue !== "boolean") {
        return c.json({ error: "Invalid status values" }, 400);
      }
      const scope = await requireElectionScope(c.env);
      const control = await readElectionControl(c.env, scope);
      const current = await loadUnifiedConfig(c.env,scope);
      if (current.electionId !== scope.electionId || current.configVersion !== (scope.configVersion ?? 1)) return c.json({error:"Election changed.",code:"STALE_CONFIG"},409);
      if (expectedConfigVersion != null && Number(expectedConfigVersion) !== current.configVersion) {
        return c.json({ error: "Configuration was modified by another administrator.", code: "STALE_CONFIG", currentVersion: current.configVersion }, 409);
      }
      const activeSessionCount = await getActiveSessionCount(c.env,scope.electionId);
      const check = ElectionMgmt.validateOperationalUpdate(current, { isLive, isPaused, isQueue }, { activeSessionCount, nowMs: Date.now() });
      if (!check.ok) return c.json({ error: Object.values(check.errors)[0], errors: check.errors }, 400);

      if(c.env.ENABLE_SCOPED_QUEUE !== "true" && check.nextOperational?.isQueue === true) return c.json({error:"Queue requires verified server-only RTDB rules and explicit activation.",code:"ELECTION_QUEUE_SCOPE_REQUIRED"},409);
      const nextVersion = current.configVersion + 1;
      const nextConfig = { ...current, operational: check.nextOperational, configVersion: nextVersion };
      const lifecycle = ElectionMgmt.deriveElectionLifecycle(nextConfig, Date.now());
      const u = c.get("user");

      const mirrorUpdated = await commitLifecycle(c, scope, control, nextConfig, lifecycle);
      await logAdminAction(c, "UPDATE_SYSTEM_STATUS", { reason: sanitizeInput(reason || "") });
      return c.json({ success: true, mirrorUpdated, message: "System status updated", configVersion: nextVersion, operational: nextConfig.operational, lifecycle });
    } catch (err) {
      console.error("[POST /admin/system/status]", err);
      return c.json({ error: err?.message || "Failed to update system status" }, 500);
    }
  });

  app.post("/admin/settings/session", requireAuth, requireRole("admin"), verifyCSRF, gateMockElectionToggle, async (c) => {
    try {
      const body = c.get("parsedBody") || (await c.req.json().catch(() => ({})));
      const scope = await requireElectionScope(c.env);
      const control = await readElectionControl(c.env, scope);
      const current = await loadUnifiedConfig(c.env,scope);
      if (current.electionId !== scope.electionId || current.configVersion !== (scope.configVersion ?? 1)) return c.json({error:"Election changed.",code:"STALE_CONFIG"},409);
      if (body.expectedConfigVersion != null && Number(body.expectedConfigVersion) !== current.configVersion) {
        return c.json({ error: "Configuration was modified by another administrator.", code: "STALE_CONFIG", currentVersion: current.configVersion }, 409);
      }
      const resolvedTimeLimit = body.votingTimeLimitMinutes !== undefined
        ? body.votingTimeLimitMinutes
        : (body.voterTime !== undefined && body.voterTime !== "" ? Number(body.voterTime) : undefined);

      const activeSessionCount = await getActiveSessionCount(c.env,scope.electionId);
      const check = ElectionMgmt.validateOperationalUpdate(
        current,
        {
          isLive: body.isLive,
          isPaused: body.isPaused,
          isQueue: body.isQueue,
          isMockElection: body.isMockElection,
          activeGrade: body.activeGrade,
          gradeSessions: body.gradeSessions,
          votingTimeLimitMinutes: resolvedTimeLimit
        },
        { activeSessionCount, nowMs: Date.now() }
      );
      if (!check.ok) return c.json({ error: Object.values(check.errors)[0], errors: check.errors }, 400);

      if(c.env.ENABLE_SCOPED_QUEUE !== "true" && check.nextOperational?.isQueue === true) return c.json({error:"Queue requires verified server-only RTDB rules and explicit activation.",code:"ELECTION_QUEUE_SCOPE_REQUIRED"},409);
      const nextVersion = current.configVersion + 1;
      const nextConfig = { ...current, operational: check.nextOperational, configVersion: nextVersion };
      const lifecycle = ElectionMgmt.deriveElectionLifecycle(nextConfig, Date.now());
      const u = c.get("user");

      const mirrorUpdated = await commitLifecycle(c, scope, control, nextConfig, lifecycle);
      await logAdminAction(c, "SET_ELECTION_OPERATIONAL_STATE", { reason: sanitizeInput(body.reason || "") });
      return c.json({
        success: true, mirrorUpdated,
        configVersion: nextVersion,
        operational: nextConfig.operational,
        lifecycle,
        ...nextConfig.operational
      });
    } catch (err) {
      console.error("[POST /admin/settings/session]", err);
      return c.json({ error: err?.message || "Failed to update session settings" }, 500);
    }
  });


  // Explicit, closed-election, superadmin-only archival. Disabled by default until
  // archive collections and the manifest are confirmed private in Firebase rules.
  app.post("/admin/election/legacy-test-archive", requireAuth, requireSuperAdmin, verifyCSRF, async (c,next) => {
    if(c.env.ENABLE_LEGACY_TEST_ARCHIVE!=="true")return c.json({success:false,code:"LEGACY_ARCHIVE_DISABLED"},409);
    const u=c.get("user");
    if(u?.roleExpiresAt&&Date.now()>Number(u.roleExpiresAt))return c.json({success:false,code:"ADMIN_ACCESS_EXPIRED"},403);
    const body=await c.req.json().catch(()=>({}));c.set("legacyArchiveBody",body);
    if(body.action==="preview"||body.action==="status")return next();
    return requireSuperReauth(c,next);
  }, async (c) => {
    if(c.env.ENABLE_LEGACY_TEST_ARCHIVE!=="true")return c.json({success:false,code:"LEGACY_ARCHIVE_DISABLED"},409);
    const body=c.get("legacyArchiveBody");
    try {
      const u=c.get("user");
      const result=await runLegacyArchiveAction(c.env,body,u?.uid||u?.email);
      if(["prepare","finalize","normalize-voters"].includes(body.action))invalidate();
      let mirrorUpdated;
      if(body.action==="prepare"){try{await repairLifecycleProjection(c.env);mirrorUpdated=true;}catch{mirrorUpdated=false;}}
      c.header("Cache-Control","no-store");
      return c.json({success:true,...result,...(mirrorUpdated===undefined?{}:{mirrorUpdated})});
    } catch(err) {
      if(err instanceof LegacyArchiveError)return c.json({success:false,code:err.code,error:err.code},err.httpStatus);
      // Do not return/log receipt identifiers, voter paths or raw evidence.
      return c.json({success:false,code:"LEGACY_ARCHIVE_OUTCOME_UNCONFIRMED",error:"Refresh archive status before retrying."},409);
    }
  });

  app.post("/admin/election/new-session", requireAuth, requireSuperAdmin, verifyCSRF, async (c) => {
    const body=await c.req.json().catch(()=>({}));
    try {
      const u=c.get("user");
      const targetElectionId = String(body.electionId || body.id || '').trim();
      if (targetElectionId && validElectionId(targetElectionId)) {
        try {
          const gate = await checkElectionEntitlementGate(c.env, createFirestoreBillingStore(c.env), {
            electionId: targetElectionId,
            action: 'create',
            authUser: u,
          });
          if (!gate.allowed) return c.json({ success: false, code: gate.reason || 'BILLING_ENTITLEMENT_REQUIRED', error: gate.reason }, 402);
        } catch {
          if (String(c.env.BILLING_ENFORCEMENT_MODE || 'audit').toLowerCase() === 'enforce') {
            return c.json({ success: false, code: 'BILLING_GATE_UNAVAILABLE', error: 'BILLING_GATE_UNAVAILABLE' }, 503);
          }
          console.warn(JSON.stringify({ event: 'billing_gate_audit_error', route: '/admin/election/new-session', tag: 'new_session_gate' }));
        }
      }
      const result=await startElectionBaseline(c.env,body,u?.uid||u?.email);
      invalidate();
      let mirrorUpdated=true;
      try { await repairLifecycleProjection(c.env); } catch { mirrorUpdated=false; }
      return c.json({success:true,...result,mirrorUpdated});
    } catch(err) {
      if(err instanceof LegacyArchiveError)return c.json({success:false,code:err.code,error:err.code},err.httpStatus);
      if(err instanceof BaselineError)return c.json({success:false,code:err.code,error:err.code,details:err.details},err.httpStatus);
      console.error("[BASELINE] commit or retrieval unconfirmed",err?.message);
      return c.json({success:false,code:"BASELINE_OUTCOME_UNCONFIRMED",error:"Refresh election settings before retrying. No successful outcome was confirmed."},409);
    }
  });

  app.post("/admin/settings/schedule", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const scope = await requireElectionScope(c.env);
      const control = await readElectionControl(c.env, scope);
      const current = await loadUnifiedConfig(c.env,scope);
      if (current.electionId !== scope.electionId || current.configVersion !== (scope.configVersion ?? 1)) return c.json({error:"Election changed.",code:"STALE_CONFIG"},409);
      if (body.expectedConfigVersion != null && Number(body.expectedConfigVersion) !== current.configVersion) {
        return c.json({ error: "Configuration was modified by another administrator.", code: "STALE_CONFIG", currentVersion: current.configVersion }, 409);
      }
      const check = ElectionMgmt.validateScheduleUpdate(current, { registration: body.registration, voting: body.voting }, Date.now());
      if (!check.ok) return c.json({ error: Object.values(check.errors)[0], errors: check.errors }, 400);

      const nextVersion = current.configVersion + 1;
      const nextConfig = { ...current, schedule: check.nextSchedule, configVersion: nextVersion };
      const lifecycle = ElectionMgmt.deriveElectionLifecycle(nextConfig, Date.now());
      const mirrorUpdated = await commitLifecycle(c, scope, control, nextConfig, lifecycle);
      await logAdminAction(c, "UPDATE_ELECTION_SCHEDULE", { reason: sanitizeInput(body.reason || "") });
      return c.json({ success: true, mirrorUpdated, configVersion: nextVersion, schedule: nextConfig.schedule, lifecycle });
    } catch (err) {
      console.error("[POST /admin/settings/schedule]", err);
      return c.json({ error: err?.message || "Failed to update election schedule" }, 500);
    }
  });

  app.get("/admin/election/audit", requireAuth, requireRole("admin"), async (c) => {
    const logs = await firestoreRunQuery(c.env, "admin_audit", {
      orderBy: [["createdAtMs", "DESCENDING"]],
      limit: 30
    }).catch(async () => {
      return firestoreRunQuery(c.env, "admin_audit", {
        orderBy: [["createdAt", "DESCENDING"]],
        limit: 30
      });
    });
    const out = logs.map((d) => {
      const ms = toMillis(d.createdAtMs || d.createdAt);
      return {
        id: d._docId,
        action: d.action || "UNKNOWN",
        adminEmail: d.adminEmail || "system",
        electionId: d.electionId || null,
        reason: d.reason || null,
        createdAt: ms ? new Date(ms).toISOString() : null
      };
    });
    return c.json({ success: true, logs: out });
  });

  app.post("/admin/strict-protocols/settings", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const { maxDevices } = await c.req.json().catch(() => ({}));
    const n = Math.floor(Number(maxDevices));
    if (!Number.isFinite(n) || n < 1 || n > 60) return c.json({ error: "Maximum devices must be between 1 and 60." }, 400);
    await firestoreSet(c.env, "settings/strictProtocols", { maxDevices: n });
    invalidate("strictProtocols");
    await logAdminAction(c, "UPDATE_STRICT_PROTOCOLS", { maxDevices: n });
    return c.json({ success: true, maxDevices: n });
  });

  app.all("/admin/settings/submission-timer", (c) =>
    c.json({ error: "Not implemented on this server.", code: "NOT_IMPLEMENTED", delivered: false }, 501)
  );
  app.all("/admin/activate-queue", (c) =>
    c.json({ error: "Not implemented on this server.", code: "NOT_IMPLEMENTED", delivered: false }, 501)
  );
}
