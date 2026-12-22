import { bindingCall, measureBackground } from "../lib/read-telemetry.js";
import { createFirestoreBillingStore } from "../lib/billing-firestore.js";
import {
  checkElectionEntitlementGate,
  computeCanonicalRequestFingerprint,
  deriveOperationIdentityAndFingerprint,
  deriveVoterOperationId,
  evaluateCapacityPolicy,
  finalizeVoterCapacityLifecycle,
  markReservationReconciliationRequired,
} from "../lib/entitlement-guard.js";
import { sessionRecord, persistLoginSession } from "../lib/auth-session.js";
import { authRtdb } from "../lib/auth-rtdb.js";
import { authState } from "../lib/auth-state.js";
import { withLoginPreflight } from "../lib/auth-preflight.js";
import { withLoginCleanup } from "../lib/auth-cleanup.js";
import { loadAuthenticationInputs } from "../lib/auth-independent.js";
import { withAuthLatency } from "../lib/auth-latency.js";
import { ballotAggregateWrite } from "../lib/aggregate-sync.js";
import {mutateQueue,readQueueStatus} from "../lib/election-queue.js";
import { scopedLoginVoter } from "../lib/election-baseline.js";
import { publishVoterProjection, rosterIdentity, rosterMatches, rosterCacheKey } from "../lib/versioned-projection.js";
import { controlGuard } from "../lib/election-control.js";
import { firestoreSnapshotAnchor } from "../lib/firebase.js";
import { readElectionControl, commitAdministrativeMutation } from "../lib/election-control.js";
import { chainHeadPrecondition } from "../lib/chain-guards.js";
import { participationView } from "../lib/participation-view.js";
import { participation } from "../lib/participation.js";
import { requireElectionScope, electionScopeGuard } from "../lib/election-scope.js";
import crypto from "node:crypto";
import { getCacheMeta, invalidate, memo } from "../lib/cache.js";
import { setCookie } from "hono/cookie";
import {
  buildDeleteWrite,
  firestoreCount,
  buildSetWrite,
  firestoreAdd,
  firestoreCommit,
  firestoreDelete,
  firestoreGet,
  firestoreGetAll,
  firestoreList,
  firestoreRunQuery,
  firestoreSet,
  rtdbGet,
  rtdbSet,
  rtdbTransaction,
  signJwtHS256
} from "../lib/firebase.js";
import {
  coarseMillis,
  decryptAccessCode,
  decryptLVN,
  encryptAccessCode,
  encryptLVN,
  getAssistedDeviceFingerprint,
  hashLVN,
  hashPasswordPBKDF2,
  verifyPasswordPBKDF2,
  HEX64,
  receiptCommitment,
  sanitizeInput,
  timingSafeEqualString,
  toMillis,
  verifyCaptcha
} from "../lib/crypto.js";
import * as ElectionMgmt from "../lib/election-management.js";
import { getUnifiedConfig } from "./settings.js";
import { extractFacultyDeviceNumber, getSharedPcDeviceLimit, resolveAssistedDeviceForRequest } from "./whitelist.js";
import { getRecovery, recoveryDeleteWrite, openVerifiedRecovery } from "../lib/recovery-store.js";
import { checkRateLimitKV, getClientIp, logAdminAction, logSecurityEvent, requireAuth, requireRole, verifyCSRF } from "../middleware/auth.js";

const QUEUE_MAX_ACTIVE = 70;
const SHARD_COUNT = 64;

const ROSTER_TTL_MS = 6 * 60 * 60 * 1000; // 6-hour TTL per Section 11

function toCompactRosterEntry(v) {
  return {
    _docId: v._docId,
    lvnLast4: v.lvnLast4 || (v.lvn ? String(v.lvn).slice(-4) : "????"),
    name: v.name || "",
    grade: v.grade || "",
    section: v.section || "",
    codeHash: v.codeHash || null,
    addedAt: v.addedAt || null
  };
}

async function loadRosterSnapshot(env, scope, control, identity) {
  const { document, readTime } = await firestoreSnapshotAnchor(env, "settings/electionStatus");
  const anchoredControl = await readElectionControl(env, document, {readTime});
  const anchoredIdentity = rosterIdentity(document, anchoredControl);
  if (Object.keys(identity).some(k=>identity[k]!==anchoredIdentity[k])) throw new Error("ROSTER_VERSION_CHANGED");
  const allVoters = await firestoreList(env, "voters", 300, {readTime});
  const voters = allVoters.map(toCompactRosterEntry);
  const doc = {...identity, voters, count:voters.length, updatedAtMs:Date.now()};
  // The persistent roster is merely a projection. A stale loader must not overwrite
  // the current roster after a coordinated administrative mutation.
  if (new TextEncoder().encode(JSON.stringify(doc)).length < 900_000) {
    try {
      await firestoreCommit(env,[electionScopeGuard(env,scope),controlGuard(env,scope,control),buildSetWrite(env,"aggregates/voter_roster",doc,{merge:false})]);
    } catch(e) { console.warn("[ROSTER] Projection not persisted:",e?.message); }
  }
  return doc;
}

export async function getVoterRoster(env, { bypassCache = false, scope, control } = {}) {
  scope = scope || await requireElectionScope(env);
  control = control || await readElectionControl(env,scope);
  const identity=rosterIdentity(scope,control);
  const key=rosterCacheKey(env,identity);
  return memo(key,ROSTER_TTL_MS,async()=>{
    if(!bypassCache){
      const doc=await firestoreGet(env,"aggregates/voter_roster").catch(()=>null);
      if(rosterMatches(doc,identity))return doc;
    }
    return loadRosterSnapshot(env,scope,control,identity);
  },{bypass:bypassCache,scaleWithBudget:false,allowStaleOnEmergency:false});
}

export async function rebuildVoterRoster(env){return getVoterRoster(env,{bypassCache:true});}


export async function getOrGenerateCode(env, type, key) {
  const doc = (await firestoreGet(env, "settings/meta_registry")) || {};
  const grades = doc.grades || {};
  const sections = doc.sections || {};
  if (type === "grade_prefix") {
    if (grades[key]) return grades[key];
    const val = crypto.randomInt(100, 1000).toString();
    await firestoreSet(env, "settings/meta_registry", { grades: { ...grades, [key]: val } });
    return val;
  }
  if (type === "section_data") {
    if (sections[key]) return sections[key];
    const secPrefix = crypto.randomInt(100, 1000).toString();
    const sectionName = key.split("_")[1] || "A";
    const letter = sectionName.charAt(0).toUpperCase();
    const nums = crypto.randomInt(10000, 100000);
    const val = { prefix: secPrefix, access_code: `${letter}-${nums}` };
    await firestoreSet(env, "settings/meta_registry", { sections: { ...sections, [key]: val } });
    return val;
  }
  return null;
}

function verifySubmitToken(env, token, jti) {
  if (!token || !jti) return false;
  const now = Math.floor(Date.now() / (10 * 60 * 1000));
  for (const w of [now, now - 1]) {
    const expected = crypto.createHmac("sha256", env.JWT_SECRET).update(`${jti}:${w}`).digest("hex");
    if (timingSafeEqualString(String(token), expected)) return true;
  }
  return false;
}

async function getLoginLockKV(env, hashedLVN) {
  if (!env.EBOTO_CACHE) return 0;
  const raw = await bindingCall(env.EBOTO_CACHE, 'kv', 'get', `vlock:${hashedLVN}`, "json").catch(() => null);
  if (raw && raw.lockedUntil && raw.lockedUntil > Date.now()) return raw.lockedUntil;
  return 0;
}

async function recordFailedLoginKV(env, hashedLVN) {
  if (!env.EBOTO_CACHE) return;
  const key = `vlock:${hashedLVN}`;
  const now = Date.now();
  let rec = await bindingCall(env.EBOTO_CACHE, 'kv', 'get', key, "json").catch(() => null);
  if (!rec || now - rec.firstAt > 15 * 60 * 1000) rec = { count: 0, firstAt: now, lockedUntil: 0 };
  rec.count++;
  if (rec.count >= 5) rec.lockedUntil = now + 10 * 60 * 1000;
  await bindingCall(env.EBOTO_CACHE, 'kv', 'put', key, JSON.stringify(rec), { expirationTtl: 900 });
}

async function clearFailedLoginKV(env, hashedLVN) {
  if (env.EBOTO_CACHE) await bindingCall(env.EBOTO_CACHE, 'kv', 'delete', `vlock:${hashedLVN}`).catch(() => {});
}

export function registerVoterRoutes(app) {
  app.post("/verify", withAuthLatency(async (c, measure) => {
    const body = await measure("request_body", () => c.req.json()).catch(() => ({}));
    const ip = getClientIp(c);
    const lvnTail = String(body.lvn || "anon").trim().slice(-6);
    const lvn = sanitizeInput(body.lvn || "");
    const code = sanitizeInput(body.code || "");
    const useRtdb = c.env.AUTH_STATE_BACKEND === "rtdb";
    const atomic = useRtdb || c.env.AUTH_ATOMIC_STATE === "true";
    const state = useRtdb ? authRtdb : authState;
    const rate = (key,max) => atomic ? state(c.env, "rate:"+key, "rate", {max,windowMs:900000}) : checkRateLimitKV(c.env,key,max,900,{shared:true});
    const failed = uid => atomic ? state(c.env,"account:"+uid,"failure") : recordFailedLoginKV(c.env,uid);
    let hashedLVN;
    const preflight = await withLoginPreflight({
      parallel: (atomic ? c.env.AUTH_ATOMIC_PARALLEL_LOCK === "true" : c.env.AUTH_PARALLEL_LOCK === "true") && Boolean(lvn && code),
      loadLock: () => measure("account_lock", () => {
        hashedLVN = hashLVN(c.env, lvn);
        return atomic ? state(c.env,"account:"+hashedLVN,"check").then(r=>r.lockedUntil) : getLoginLockKV(c.env, hashedLVN);
      }),
      proceed: async readLock => {
    const [ipRl, failRl] = await Promise.all([
      measure("login_rate_limit", () => rate(`vlogin:${ip}:${lvnTail}`, 15)),
      measure("network_rate_limit", () => rate(`vfail:${ip}`, 1000))
    ]);
    if (ipRl.limited) return c.json({ error: "Too many login attempts for this LVN. Please try again in 15 minutes." }, 429);
    if (failRl.limited) return c.json({ error: "Too many failed login attempts from this network. Please try again later." }, 429);

    if (!(await measure("captcha", () => verifyCaptcha(c.env, body.captchaToken)))) return c.json({ error: "Captcha verification failed" }, 403);

    if (!lvn || !code) return c.json({ error: "Missing credentials." }, 400);

    if (await readLock()) {
      return c.json({ error: "Too many failed attempts. Please wait a few minutes and try again." }, 429);
    }

        return null;
      }
    });
    if (preflight) return preflight;

    const deviceFingerprint = getAssistedDeviceFingerprint(c);
    const { unifiedConfig, deviceDoc, assistedSession, voter } = await loadAuthenticationInputs({
      loadConfig: () => measure("election_config", () => getUnifiedConfig(c.env)),
      loadVoter: () => measure("voter_lookup", () => firestoreGet(c.env, `voters/${hashedLVN}`)),
      loadDevice: config => measure("device_tracking_read", () => rtdbGet(c.env, `deviceTrackingByElection/${config.electionId}/${deviceFingerprint}`)),
      loadAssisted: () => measure("assisted_device", () => resolveAssistedDeviceForRequest(c, { parallelLookup: c.env.AUTH_ASSISTED_PARALLEL === "true" }))
    });

    // deviceTracking/{fingerprint}/{hashedLVN}: lastLoginMs  (RTDB: no per-write quota, atomic per child)
    const deviceLvns = deviceDoc && typeof deviceDoc === "object" ? Object.keys(deviceDoc) : [];
    if (deviceLvns.length) {
      const usedLvns = deviceLvns;
      if (!usedLvns.includes(hashedLVN) && usedLvns.length >= 10) {
        return c.json({ error: "Device Limit Reached: Maximum 10 voters allowed per device." }, 403);
      }
    }

    if (!voter) {
      await measure("failed_login_record", () => failed(hashedLVN));
      return c.json({ error: "Invalid Credentials." }, 401);
    }

    const ok = await measure("password_verification", () => verifyPasswordPBKDF2(code.toUpperCase(), String(voter.code || "")));
    if (!ok) {
      await measure("failed_login_record", () => failed(hashedLVN));
      await measure("security_event", () => logSecurityEvent(c, "FAILED_LOGIN", { reason: "Invalid code" }));
      return c.json({ error: "Invalid Credentials." }, 401);
    }
    if (atomic) {
      const decision = await measure("failed_login_clear", () => state(c.env,"account:"+hashedLVN,"success"));
      if (!decision.allowed) return c.json({error:"Too many failed attempts. Please wait a few minutes and try again."},429);
    }
    return withLoginCleanup(
      () => atomic ? Promise.resolve() : measure("failed_login_clear", () => clearFailedLoginKV(c.env, hashedLVN)),
      async () => {

    let loginVoter;
    try { loginVoter=scopedLoginVoter(voter,unifiedConfig.electionId); }
    catch { return c.json({error:"Legacy participation requires reconciliation.",code:"PARTICIPATION_UNCLASSIFIED"},409); }
    if (loginVoter.isMissed === true) return c.json({ error: "Voting Session Expired: You missed the cutoff time." }, 403);

    const isMockElectionLogin = unifiedConfig.operational.isMockElection === true;
    if (voter.isTrap === true) {
      await measure("security_event", () => logSecurityEvent(c, "HONEYTOKEN_USED", { method: "LOGIN_ATTEMPT" }));
      if (isMockElectionLogin) {
        const csrfToken = crypto.randomBytes(32).toString("hex");
        const jti = crypto.randomBytes(16).toString("hex");
        const sessionToken = await measure("jwt_generation", () => signJwtHS256(
          { uid: hashedLVN, grade: voter.grade, role: "voter", csrfToken, jti, electionId: unifiedConfig.electionId, isMockElection: true },
          c.env.JWT_SECRET,
          3600
        ));
        setCookie(c, "__session", sessionToken, { httpOnly: true, secure: true, sameSite: "None", path: "/", maxAge: 3600 });
        return c.json({ success: true, electionId: unifiedConfig.electionId, name: voter.name, grade: voter.grade, section: voter.section || "", csrfToken, isQueue: false, isMockElection: true });
      }
      const fakeToken = await measure("jwt_generation", () => signJwtHS256({ uid: hashedLVN, grade: "12", role: "shadow_realm" }, c.env.JWT_SECRET, 3600));
      return c.json({ name: "JOHN DOE (TEST)", grade: "12", section: "TEST", token: fakeToken, csrfToken: "" });
    }

    const nowMs = Date.now();
    const isQueue = unifiedConfig.operational.isQueue === true;
    if (isQueue && c.env.ENABLE_SCOPED_QUEUE !== "true") return c.json({error:"Queue activation has not been validated.",code:"ELECTION_QUEUE_SCOPE_REQUIRED"},503);
    const loginAuth = ElectionMgmt.authorizeVoterLogin({ config: unifiedConfig, voter: { exists: true, ...loginVoter }, nowMs });
    if (!loginAuth.allowed) {
      if (loginAuth.code === "ALREADY_VOTED") {
        if (isQueue && (voter.grade || unifiedConfig.operational.activeGrade)) {
          await measure("queue_release", () => mutateQueue(c.env,{electionId:unifiedConfig.electionId,grade:voter.grade || unifiedConfig.operational.activeGrade,uid:hashedLVN,action:"release"})).catch(() => {});
        }
        await measure("security_event", () => logSecurityEvent(c, "DUPLICATE_VOTE_ATTEMPT", { hashedLVN }));
      }
      return c.json({ error: loginAuth.error, code: loginAuth.code }, loginAuth.status);
    }

    const hasQueueBypassDevice = !!(assistedSession?.data?.queueBypass === true);

    const sessionPath = `activeSessionsByElection/${unifiedConfig.electionId}/${hashedLVN}`;
    const limitMinutes = unifiedConfig.operational.votingTimeLimitMinutes || ElectionMgmt.DEFAULT_VOTING_TIME_LIMIT_MINUTES;
    const input = { electionId: unifiedConfig.electionId, nowMs, limitMs: limitMinutes * 60 * 1000 };
    const track = () => deviceLvns.includes(hashedLVN) ? Promise.resolve() : measure("device_tracking_write", () => rtdbSet(c.env, `deviceTrackingByElection/${unifiedConfig.electionId}/${deviceFingerprint}/${hashedLVN}`, nowMs));
    let sessionExpiresAtMs;
    try {
      if (isQueue && !hasQueueBypassDevice) {
        // Keep queue admission before persistence, as in the previous workflow.
        const [read] = await Promise.allSettled([measure("session_read", () => rtdbGet(c.env, sessionPath)), Promise.resolve().then(track)]);
        if (read.status === "rejected") throw read.reason;
        const proposed = sessionRecord(read.value, input);
        let ticket;
        try {
          const queue = await measure("queue_join", () => mutateQueue(c.env,{electionId:unifiedConfig.electionId,grade:voter.grade,uid:hashedLVN,action:"join",expiresAtMs:proposed.sessionExpiresAtMs}));
          ticket = queue?.users?.[hashedLVN];
          if (!ticket || !["waiting","active"].includes(ticket.status)) return c.json({error:"Queue ticket unavailable.",code:"QUEUE_NOT_ADMITTED"},409);
        } catch (err) {
          if (["QUEUE_SESSION_EXPIRED","QUEUE_TICKET_TERMINAL"].includes(err?.message)) return c.json({error:"Your queue session has ended.",code:"SESSION_EXPIRED"},403);
          return c.json({error:"Queue temporarily unavailable. Please try again.",code:"QUEUE_UNAVAILABLE"},503);
        }
        const capMs = Math.min(proposed.sessionExpiresAtMs, ticket.expiresAtMs);
        const saved = await measure("session_write", () => rtdbTransaction(c.env, sessionPath, current => sessionRecord(current, {...input, capMs})));
        sessionExpiresAtMs = saved.sessionExpiresAtMs;
      } else {
        const saved = await persistLoginSession({input, track, transact: update => measure("session_write", () => rtdbTransaction(c.env, sessionPath, update))});
        sessionExpiresAtMs = saved.sessionExpiresAtMs;
      }
      if (!Number.isFinite(sessionExpiresAtMs) || sessionExpiresAtMs <= Date.now()) throw Error("SESSION_EXPIRED");
    } catch (err) {
      if (err?.message === "SESSION_EXPIRED") return c.json({error:"Your individual voting session time limit has expired.",code:"SESSION_EXPIRED"},403);
      return c.json({error:"Voting session temporarily unavailable. Please try again.",code:"SESSION_UNAVAILABLE"},503);
    }

    const csrfToken = crypto.randomBytes(32).toString("hex");
    const jti = crypto.randomBytes(16).toString("hex");
    const ttl = Math.max(60, Math.ceil((sessionExpiresAtMs - nowMs) / 1000) + 300);
    const sessionToken = await measure("jwt_generation", () => signJwtHS256(
      { uid: hashedLVN, grade: voter.grade, role: "voter", csrfToken, jti, electionId: unifiedConfig.electionId, sessionExpiresAtMs, queueBypass: hasQueueBypassDevice },
      c.env.JWT_SECRET,
      ttl
    ));

    setCookie(c, "__session", sessionToken, { httpOnly: true, secure: true, sameSite: "None", path: "/", maxAge: 3600 });
    const ad = assistedSession?.data || null;
    return c.json({
      success: true,
      electionId: unifiedConfig.electionId,
      name: voter.name,
      grade: voter.grade,
      section: voter.section || "",
      csrfToken,
      isQueue: isQueue && !hasQueueBypassDevice,
      queueBypass: hasQueueBypassDevice,
      assistedDevice: hasQueueBypassDevice,
      assistedDeviceExpiresAt: hasQueueBypassDevice ? new Date(assistedSession.expiresAtMs).toISOString() : null,
      assistedDeviceTokenPreview: hasQueueBypassDevice ? (ad.tokenPreview || "----...----") : null,
      assistedDeviceName: hasQueueBypassDevice ? (ad.deviceName || "Representative Device") : null,
      assistedDeviceRepresentativeName: hasQueueBypassDevice ? (ad.representativeName || "Unknown Representative") : null,
      assistedDeviceFacultyDeviceNumber: hasQueueBypassDevice ? extractFacultyDeviceNumber(ad) : null,
      assistedDeviceBadgeType: hasQueueBypassDevice ? (ad.badgeType || "trusted_student_device") : null,
      assistedDeviceUseFor: hasQueueBypassDevice ? (ad.useFor || "") : null,
      assistedDeviceSharedPcLimit: hasQueueBypassDevice && ad.applyToOtherPcDevicesOnSameIp === true ? getSharedPcDeviceLimit(ad) : null,
      ...(isQueue && !hasQueueBypassDevice ? { queueKey: hashedLVN } : {})
    });
      }
    );
  }));

  app.get("/voter/queue-status", requireAuth, requireRole("voter"), async (c) => {
    const u=c.get("user"); const scope=await requireElectionScope(c.env);
    c.header("Cache-Control","no-store");
    if(u.electionId!==scope.electionId||u.isMockElection===true)return c.json({code:"ELECTION_SESSION_CHANGED"},409);
    if(scope.isQueue!==true)return c.json({electionId:scope.electionId,status:"disabled"});
    if(c.env.ENABLE_SCOPED_QUEUE!=="true")return c.json({code:"ELECTION_QUEUE_SCOPE_REQUIRED"},503);
    if(!Number.isFinite(u.sessionExpiresAtMs)||u.sessionExpiresAtMs<=Date.now())return c.json({electionId:scope.electionId,status:"expired"});
    return c.json(await readQueueStatus(c.env,{electionId:scope.electionId,grade:u.grade,uid:u.uid}));
  });

  // Readiness is a registry count, not a published result aggregate.
  app.get("/admin/voters/readiness", requireAuth, requireRole("admin"), async (c) => {
    c.header("Cache-Control", "no-store");
    const scope = await requireElectionScope(c.env);
    const count = await firestoreCount(c.env, "voters");
    const checked = await requireElectionScope(c.env);
    if (checked.electionId !== scope.electionId || checked._updateTime !== scope._updateTime)
      return c.json({ error: "Election changed; retry readiness check." }, 409);
    if (!Number.isSafeInteger(count) || count < 0) return c.json({ error: "Invalid registry count." }, 503);
    return c.json({ success: true, electionId: scope.electionId, count });
  });

  app.get("/admin/voters", requireAuth, requireRole("admin"), async (c) => {
    const bypass = c.req.query("refresh") === "1";
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env,scope);
    const roster = await getVoterRoster(c.env, { bypassCache: bypass,scope,control });
    const allVoters = roster.voters || [];
    const rosterMeta = getCacheMeta(rosterCacheKey(c.env,rosterIdentity(scope,control)));
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") || "50", 10)));
    const gradeFilter = sanitizeInput(c.req.query("grade") || "ALL");
    const search = sanitizeInput((c.req.query("search") || "").toLowerCase());

    let filtered = allVoters.slice();
    if (gradeFilter !== "ALL") filtered = filtered.filter((v) => String(v.grade) === String(gradeFilter));
    if (search) {
      filtered = filtered.filter((v) =>
        (v.name || "").toLowerCase().includes(search) ||
        (v.lvnLast4 || "").toLowerCase().includes(search) ||
        (v.section || "").toLowerCase().includes(search) ||
        String(v.grade || "").toLowerCase().includes(search)
      );
    }
    filtered.sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));

    const total = filtered.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const safePage = Math.min(page, totalPages);
    const slice = filtered.slice((safePage - 1) * limit, safePage * limit);

    const fresh = await firestoreGetAll(c.env, slice.map(v => `voters/${v._docId}`));
    const byId = new Map(fresh.filter(Boolean).map(v => [v._docId, v]));
    const checkedScope = await requireElectionScope(c.env);
    const checkedControl = await readElectionControl(c.env,checkedScope);
    if (checkedScope._updateTime !== scope._updateTime || checkedControl._updateTime !== control._updateTime) return c.json({error: "Election or roster changed; refresh the list."}, 409);
    const voters = slice.map((v) => {
      const status = participationView(byId.get(v._docId), scope.electionId);
      const last4 = v.lvnLast4 || (v.lvn ? String(v.lvn).slice(-4) : "????");
      return {
        id: v._docId,
        lvnMasked: `••••${last4}`,
        name: v.name || "",
        grade: v.grade || "",
        section: v.section || "",
        code: v.codeHash ? decryptAccessCode(c.env, v.codeHash) || "ERROR" : null,
        ...status,
        addedAt: v.addedAt || null
      };
    });

    c.header("Cache-Control", "no-store");
    return c.json({
      voters,
      electionId: scope.electionId,
      statusCheckedAt: new Date().toISOString(),
      pagination: { page: safePage, limit, total, totalPages, hasNext: safePage < totalPages, hasPrev: safePage > 1 },
      cacheAge: roster.updatedAtMs ? new Date(roster.updatedAtMs).toISOString() : new Date().toISOString(),
      rosterUpdatedAtMs: roster.updatedAtMs || Date.now(),
      cacheAgeMs: rosterMeta.ageMs ?? 0
    });
  });

  app.post("/admin/voters/cache-refresh", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    invalidate("voters:roster");
    const [roster, liveCount] = await Promise.all([
      rebuildVoterRoster(c.env),
      firestoreCount(c.env, "voters").catch(() => null)
    ]);
    const countMatch = liveCount === null ? null : liveCount === roster.count;
    await logAdminAction(c, "VOTER_CACHE_REFRESH", { count: roster.count, liveCount, countMatch });
    return c.json({
      success: true,
      count: roster.count,
      liveCount,
      countMatch,
      cachedAt: new Date(roster.updatedAtMs).toISOString(),
      updatedAtMs: roster.updatedAtMs
    });
  });

  app.get("/api/admin/voters/validation", requireAuth, requireRole("admin"), async (c) => {
    const scope = await requireElectionScope(c.env);
    const voters = (await firestoreList(c.env, "voters")).map(voter => ({
      ...toCompactRosterEntry(voter),
      participation: participationView(voter, scope.electionId)
    }));
    const checkedScope = await requireElectionScope(c.env);
    if (checkedScope._updateTime !== scope._updateTime) return c.json({error: "Election changed; retry validation."}, 409);
    const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    const byName = new Map();
    const incomplete = [];
    const issueIds = new Set();

    for (const v of voters) {
      const view = v.participation;
      const {hasVoted, deletionProtected, participation: participationState} = view;
      const key = norm(v.name);
      if (key) {
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push({ ...v, hasVoted, deletionProtected, participation: participationState });
      }
      const missing = [];
      if (!v.name || !String(v.name).trim()) missing.push("Missing name");
      const g = parseInt(String(v.grade || ""), 10);
      if (!Number.isFinite(g) || g < 7 || g > 12) missing.push("Missing grade");
      if (!v.section || !String(v.section).trim()) missing.push("Missing section");
      if (!v.codeHash) missing.push("Missing access code");
      if (!v.lvnLast4 || v.lvnLast4 === "????" || String(v.lvnLast4).length < 4) missing.push("Missing LVN");
      if (missing.length > 0) {
        issueIds.add(v._docId);
        incomplete.push({ id: v._docId, name: v.name || "Unknown", lvnMasked: `••••${v.lvnLast4 || "????"}`, grade: v.grade || "", section: v.section || "", hasVoted, deletionProtected, participation: participationState, missing });
      }
    }
    const duplicates = [];
    let duplicateGroups = 0;
    for (const [, group] of byName.entries()) {
      if (group.length < 2) continue;
      duplicateGroups++;
      for (const v of group) {
        issueIds.add(v._docId);
        duplicates.push({ id: v._docId, name: v.name || "Unknown", lvnMasked: `••••${v.lvnLast4 || "????"}`, grade: v.grade || "—", section: v.section || "—", hasVoted: v.hasVoted, deletionProtected: v.deletionProtected, participation: v.participation, match: `Exact Name (${group.length} records)` });
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      success: true,
      checkedAt: new Date().toISOString(),
      electionId: scope.electionId,
      summary: { recordsChecked: voters.length, issuesFound: issueIds.size, duplicateGroups, duplicateCount: duplicates.length, incompleteCount: incomplete.length },
      duplicates,
      incomplete
    });
  });

  app.post("/admin/voters/add", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({error: "Administrative roster changes require a non-open election."}, 409);
    const body = await c.req.json().catch(() => ({}));
    const electionConfig = await getUnifiedConfig(c.env);
    const regAuth = ElectionMgmt.authorizeRegistrationAction({
      config: electionConfig,
      adminOverride: body.adminOverride === true,
      overrideReason: body.overrideReason || "",
      nowMs: Date.now()
    });
    if (!regAuth.allowed) return c.json({ error: regAuth.error, code: regAuth.code }, regAuth.status);
    if (regAuth.overridden) {
      await logAdminAction(c, "REGISTRATION_OVERRIDE_BULK_ADD", {
        reason: sanitizeInput(body.overrideReason || "Admin override"),
        electionId: electionConfig.electionId
      });
    }

    const grade = sanitizeInput(body.grade || "");
    const section = sanitizeInput(body.section || "").toUpperCase();
    const names = Array.isArray(body.names) ? body.names.map((n) => sanitizeInput(n)).filter(Boolean) : [];
    if (!grade || Number.isNaN(parseInt(grade))) return c.json({ error: "Invalid grade value." }, 400);
    if (!section) return c.json({ error: "Section is required." }, 400);
    if (names.length === 0) return c.json({ error: "At least one student name is required." }, 400);

    const targetGrade = String(parseInt(grade));
    const sectionKey = `${targetGrade}_${section}`;
    const uniqueNames = Array.from(new Set(names.map((n) => n.toUpperCase().trim()).filter(Boolean)));
    if (uniqueNames.length === 0) return c.json({ error: "At least one student name is required." }, 400);

    const [sectionData, gradePrefix, existingVoters] = await Promise.all([
      getOrGenerateCode(c.env, "section_data", sectionKey),
      getOrGenerateCode(c.env, "grade_prefix", targetGrade),
      firestoreList(c.env, "voters")
    ]);

    const existingByName = new Map();
    for (const v of existingVoters) {
      if (v.name) existingByName.set(String(v.name).toUpperCase().trim(), v);
    }

    // Check protected records BEFORE reserving capacity
    const newNames = [];
    const existingNames = [];
    for (const cleanName of uniqueNames) {
      const existing = existingByName.get(cleanName);
      if (existing) {
        if (!existing._updateTime || existing.hasVoted === true) {
          return c.json({ error: "Protected voter record requires reconciliation." }, 409);
        }
        existingNames.push(cleanName);
      } else {
        newNames.push(cleanName);
      }
    }

    const electionId = scope?.electionId || electionConfig?.electionId;
    const authUser = c.get("user") || null;
    const envName = String(c.env.BILLING_ENVIRONMENT || "sandbox").toLowerCase();
    const billingStore = createFirestoreBillingStore(c.env);
    const idempotencyKey = c.req.header("x-idempotency-key") || await deriveVoterOperationId({
      environment: envName,
      institutionId: authUser?.institutionId || "",
      electionId,
      grade: targetGrade,
      section,
      names: uniqueNames,
      route: "admin_voters_add",
    });
    const requestFingerprint = await computeCanonicalRequestFingerprint({
      environment: envName,
      institutionId: authUser?.institutionId || "",
      electionId,
      route: "admin_voters_add",
      operation: "register_voter",
      grade: targetGrade,
      section,
      names: uniqueNames,
    });

    const billingGate = await checkElectionEntitlementGate(c.env, billingStore, {
      electionId,
      action: "register_voter",
      additionalVoters: newNames.length,
      idempotencyKey,
      requestFingerprint,
      authUser,
    });
    if (!billingGate.allowed) {
      return c.json({ error: "Purchased voter capacity exceeded or entitlement inactive.", code: billingGate.code }, billingGate.status || 402);
    }
    const reservedCapacityActive = billingGate.mutated === true && newNames.length > 0;
    const prefix = String(c.env.BILLING_COLLECTION_PREFIX || "billing_sandbox");

    const accessCode = sectionData.access_code;
    const sectionPrefix = sectionData.prefix;
    const hashedCode = await hashPasswordPBKDF2(accessCode.toUpperCase());
    const encCode = encryptAccessCode(c.env, accessCode);

    const writes = [];
    let added = 0;
    let updated = 0;
    const nowMs = Date.now();

    for (const cleanName of existingNames) {
      const existing = existingByName.get(cleanName);
      writes.push(
        buildSetWrite(c.env, `voters/${existing._docId}`, {
          grade: targetGrade,
          section,
          code: hashedCode,
          codeHash: encCode,
          updatedAtMs: nowMs
        }, { currentDocument: { updateTime: existing._updateTime } })
      );
      updated++;
    }
    for (const cleanName of newNames) {
      const lvn = `${gradePrefix}${sectionPrefix}${crypto.randomInt(1000000, 9999999)}`;
      const hashedLVN = hashLVN(c.env, lvn);
      writes.push(
        buildSetWrite(c.env, `voters/${hashedLVN}`, {
          lvnEncrypted: encryptLVN(c.env, lvn),
          lvnLast4: lvn.slice(-4),
          name: cleanName,
          nameKey: cleanName,
          grade: targetGrade,
          section,
          code: hashedCode,
          codeHash: encCode,
          hasVoted: false,
          addedAt: new Date(nowMs).toISOString()
        }, { merge: false, currentDocument: { exists: false } })
      );
      added++;
    }

    // Atomic durable mutation evidence (zero PII) written in same Firestore commit
    const evidenceDocId = `${electionId}_${idempotencyKey}`;
    writes.push(
      buildSetWrite(c.env, `mutation_evidence/${evidenceDocId}`, {
        electionId,
        idempotencyKey,
        requestFingerprint,
        route: "admin_voters_add",
        status: "COMMITTED",
        createdCount: added,
        updatedCount: updated,
        releasedCount: 0,
        committedAtMs: nowMs
      }, { merge: false, currentDocument: { exists: false } })
    );

    let commitResult;
    try {
      commitResult = await commitAdministrativeMutation(c.env, scope, control, writes);
    } catch (mutErr) {
      if (reservedCapacityActive) {
        // HF03 RC3-005: release ONLY on authoritative confirmedNotWritten evidence
        const isConfirmedFailure = mutErr?.confirmedNotWritten === true;
        if (isConfirmedFailure) {
          await finalizeVoterCapacityLifecycle({
            store: billingStore,
            collectionPrefix: prefix,
            electionId,
            idempotencyKey,
            confirmedFailed: true,
            reason: "voter_write_confirmed_failed",
            mutationEvidence: { route: "admin_voters_add", status: "FAILED", failedCount: added, reason: "precondition_or_conflict" },
          }).catch(() => {});
          throw mutErr;
        }
        await markReservationReconciliationRequired({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          reason: "voter_write_outcome_unknown",
          mutationEvidence: { route: "admin_voters_add", status: "UNKNOWN", unresolvedCount: added },
        }).catch(() => {});
        return c.json({
          success: false,
          error: "Voter registration outcome could not be confirmed; reservation retained for reconciliation.",
          code: "REGISTRATION_OUTCOME_UNKNOWN",
          operationId: idempotencyKey,
          capacityStatus: "RECONCILIATION_REQUIRED",
        }, 503);
      }
      throw mutErr;
    }

    let capacityStatus = reservedCapacityActive ? "COMMITTED" : "NOT_REQUIRED";
    if (reservedCapacityActive) {
      try {
        const fin = await finalizeVoterCapacityLifecycle({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          committedCount: added,
          releasedCount: Math.max(0, newNames.length - added),
          unresolvedCount: 0,
          mutationEvidence: {
            route: "admin_voters_add",
            evidenceDocId,
            status: "COMMITTED",
            createdCount: added,
            updatedCount: updated,
            commitTime: commitResult?.commitTime || null,
          },
        });
        capacityStatus = (fin?.status === 200 && fin?.body?.state) ? fin.body.state : "RECONCILIATION_REQUIRED";
      } catch {
        capacityStatus = "RECONCILIATION_REQUIRED";
        await markReservationReconciliationRequired({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          reason: "post_write_commit_failed",
          mutationEvidence: { route: "admin_voters_add", evidenceDocId, status: "COMMITTED", createdCount: added, updatedCount: updated },
        }).catch(() => {});
      }
    }

    invalidate("voters:roster");
    await logAdminAction(c, "VOTERS_UPSERT", { grade: targetGrade, section, added, updated });
    const statusCode = capacityStatus === "RECONCILIATION_REQUIRED" ? 202 : 200;
    return c.json({
      success: true,
      message: `Processed ${uniqueNames.length}. Promoted/Updated: ${updated}, New: ${added}`,
      accessCode,
      added,
      updated,
      operationId: idempotencyKey,
      capacityStatus,
    }, statusCode);
  });

  app.get("/admin/voters/reveal-lvn/:id", requireAuth, requireRole("admin"), async (c) => {
    const rl = await checkRateLimitKV(c.env, `reveal:${getClientIp(c)}`, 10, 60);
    if (rl.limited) return c.json({ error: "Too many LVN reveal requests. Please slow down." }, 429);

    const id = sanitizeInput(c.req.param("id") || "");
    if (!HEX64.test(id)) return c.json({ error: "Invalid voter ID." }, 400);
    const data = await firestoreGet(c.env, `voters/${id}`);
    if (!data) return c.json({ error: "Voter not found." }, 404);
    const lvn = data.lvnEncrypted ? decryptLVN(c.env, data.lvnEncrypted) : data.lvn;
    if (!lvn) return c.json({ error: "LVN not available for this voter." }, 404);
    await logAdminAction(c, "ADMIN_REVEAL_LVN", { voterId: id, voterName: data.name || "Unknown" });
    return c.json({ lvn });
  });

  app.post("/admin/voters/delete", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({error: "Administrative roster changes require a non-open election."}, 409);
    const body = await c.req.json().catch(() => ({}));
    const rawId = sanitizeInput(body.id || "");
    const rawLvn = sanitizeInput(body.lvn || "");
    const docId = HEX64.test(rawId) ? rawId : (rawLvn ? hashLVN(c.env, rawLvn) : "");
    if (!docId) return c.json({ error: "Voter ID required." }, 400);
    const v = await firestoreGet(c.env, `voters/${docId}`);
    if (!v) return c.json({ error: "Voter not found." }, 404);
    if (v.hasVoted === true) {
      return c.json({ error: "Cannot remove a voter that has already voted." }, 409);
    }
    if (!v._updateTime) return c.json({error: "Voter version unavailable."}, 503);
    const delPolicy = evaluateCapacityPolicy(c.env);
    if (String(c.env.BILLING_ENFORCEMENT_MODE || "audit").toLowerCase() === "enforce" && !delPolicy.allowed) {
      return c.json({ error: "Capacity release policy is not configured.", code: delPolicy.code }, 503);
    }
    const commit = await commitAdministrativeMutation(c.env, scope, control, [buildDeleteWrite(c.env, `voters/${docId}`, {updateTime: v._updateTime})]);
    await publishVoterProjection(c.env, docId, commit.commitTime, { electionId: scope.electionId, deleted: true }).catch(() => {});
    invalidate("voters:roster");
    await logAdminAction(c, "VOTER_DELETE", { voterId: docId, voterName: v.name || "Unknown" });
    return c.json({ success: true });
  });

  app.post("/admin/voters/reset", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({ error: "Pause or close voting before resetting a ballot.", code: "VOTER_RESET_REQUIRES_PAUSE" }, 409);
    const body = await c.req.json().catch(() => ({}));
    if (body.electionId != null && body.electionId !== scope.electionId) {
      return c.json({ error: "Election changed. Reload the roster.", code: "ELECTION_SESSION_CHANGED" }, 409);
    }
    const rawId = sanitizeInput(body.id || "");
    const rawLvn = sanitizeInput(body.lvn || "");
    const providedReceipt = sanitizeInput(body.receipt || "").toLowerCase();
    const docId = HEX64.test(rawId) ? rawId : (rawLvn ? hashLVN(c.env, rawLvn) : "");
    if (!docId) return c.json({ error: "Voter ID required." }, 400);
    if (providedReceipt && !HEX64.test(providedReceipt)) return c.json({ error: "Invalid receipt format." }, 400);

    const u = c.get("user");
    const keyHeader = c.req.header("x-admin-key") || "";
    const breakGlass = String(u?.role || "").toLowerCase() === "superadmin" ||
      (keyHeader && c.env.ADMIN_KEY && timingSafeEqualString(String(keyHeader), String(c.env.ADMIN_KEY)));

    const [voterData, recoveryDoc] = await Promise.all([
      firestoreGet(c.env, `voters/${docId}`),
      getRecovery(c.env, scope.electionId, docId)
    ]);
    if (!voterData) return c.json({ error: "Voter not found." }, 404);

    if (!voterData._updateTime) return c.json({ error: "Voter version unavailable." }, 503);
    const state = participation(voterData, scope.electionId);
    if (state === "UNCLASSIFIED" || state === "HISTORICAL") return c.json({ error: "Participation requires separate reconciliation." }, 409);
    const writes = [];
    let revoked = false;
    if (voterData.hasVoted === true) {
      let targetReceipt = providedReceipt || null;
      if (!targetReceipt) {
        const saved = openVerifiedRecovery(c.env, recoveryDoc, { electionId: scope.electionId, voterId: docId, voter: voterData });
        targetReceipt = saved?.receipt || null;
      }
      if (!targetReceipt) {
        return c.json({ error: "Cannot reset: this voter's ballot could not be identified. Provide the receipt the voter was given.", code: "VOTER_RESET_RECEIPT_REQUIRED" }, 409);
      }
      if (voterData.ballotCommit) {
        if (!timingSafeEqualString(voterData.ballotCommit, receiptCommitment(c.env, docId, targetReceipt))) {
          return c.json({ error: "That receipt does not belong to this voter." }, 403);
        }
      } else if (!breakGlass) {
        return c.json({ error: "This voter was recorded before ownership proofs existed. A superadmin (or X-Admin-Key) is required." }, 403);
      }

      const revokeId = `revoke_${crypto.createHash("sha256").update(targetReceipt).digest("hex")}`;
      const [voteData, existingRevoke] = await Promise.all([
        firestoreGet(c.env, `votes/${targetReceipt}`),
        firestoreGet(c.env, `votes/${revokeId}`)
      ]);
      if (!voteData || voteData.type === "REVOCATION") return c.json({ error: "No active ballot found for that receipt." }, 404);
      if (voteData.electionId !== scope.electionId) return c.json({ error: "Ballot election identity is unverified or historical." }, 409);
      if (existingRevoke) return c.json({ error: "That ballot was already revoked." }, 409);

      const shardId = voteData.shardId;
      if (!voteData._updateTime) return c.json({error: "Ballot version unavailable."}, 503);
      writes.push({verify: buildSetWrite(c.env, `votes/${targetReceipt}`, {}).update.name, currentDocument: {updateTime: voteData._updateTime}});
      const chainDoc = await firestoreGet(c.env, `_meta/${shardId}`);
      if (!chainDoc || !Number.isSafeInteger(voteData.sequence) || voteData.sequence < 1 || chainDoc.count < voteData.sequence) return c.json({error:"Ballot chain requires reconciliation."},409);
      const prevHash = chainDoc?.hash || `GENESIS_${shardId}`;
      const sequence = Number(chainDoc?.count || 0) + 1;
      const revocationHash = crypto.createHash("sha256").update(`REVOKE:${targetReceipt}:${prevHash}`).digest("hex");

      writes.push(
        ballotAggregateWrite(c.env, voteData, -1),
        buildSetWrite(c.env, `votes/${revokeId}`, {
          electionId: scope.electionId,
          type: "REVOCATION",
          targetReceipt,
          shardId,
          hash: revocationHash,
          prevHash,
          sequence,
          createdAtMs: Date.now()
        }, { merge: false, currentDocument: { exists: false } }),
        buildSetWrite(c.env, `_meta/${shardId}`, { electionId: scope.electionId, hash: revocationHash, count: sequence, updatedAtMs: Date.now() }, { currentDocument: chainHeadPrecondition(scope.electionId, shardId, chainDoc) })
      );
      revoked = true;
    }

    writes.push(
      buildSetWrite(
        c.env,
        `voters/${docId}`,
        { hasVoted: false },
        { merge: true, currentDocument: { updateTime: voterData._updateTime }, deleteFields: ["receipt", "lastBallotId", "ballotCommit", "votedAt", "votedAtMs", "votedElectionId", "votingStatus", "integrityStatus", "assistedVoted"] }
      )
    );
    if (recoveryDoc) writes.push(recoveryDeleteWrite(c.env, scope.electionId, docId, recoveryDoc));
    const commit = await commitAdministrativeMutation(c.env, scope, control, writes);
    await publishVoterProjection(c.env, docId, commit.commitTime, {
      electionId: scope.electionId, hasVoted: false, isMissed: false, integrityStatus: "PENDING", updatedAt: coarseMillis()
    }).catch(() => {});
    invalidate("voters:roster");
    invalidate("dashboard:");
    invalidate("pubrec:");
    await logAdminAction(c, "VOTER_RESET", { voterId: docId, ballotRevoked: revoked });
    return c.json({ success: true, ballotRevoked: revoked });
  });

  app.post("/admin/voters/reset-missed", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    const body = await c.req.json().catch(() => ({}));
    const lvn = sanitizeInput(body.lvn || "");
    if (!lvn) return c.json({ error: "LVN required" }, 400);
    const hashedLVN = hashLVN(c.env, lvn);
    const voter = await firestoreGet(c.env, `voters/${hashedLVN}`);
    if (!voter?._updateTime) return c.json({error:"Voter unavailable."},404);
    if (voter.missedElectionId !== scope.electionId || voter.isMissed !== true) return c.json({ success: true });
    const commit = await commitAdministrativeMutation(c.env, scope, control, [
      buildSetWrite(c.env, `voters/${hashedLVN}`, { isMissed: false }, { merge: true, currentDocument:{updateTime:voter._updateTime}, deleteFields: ["missedAt", "missedAtMs", "missedElectionId"] })
    ]);
    await publishVoterProjection(c.env, hashedLVN, commit.commitTime, {
      ...participationView({ ...voter, isMissed: false }, scope.electionId), updatedAt: coarseMillis()
    }).catch(() => {});
    await logAdminAction(c, "RESET_MISSED", { lvn: "***" });
    return c.json({ success: true });
  });

  app.post("/admin/session/end", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    const activeGrade = scope?.activeGrade || "ALL";
    const where = [];
    if (activeGrade && activeGrade !== "ALL" && activeGrade !== 0) {
      where.push(["grade", "==", String(activeGrade)]);
    }
    const unvoted = (await Promise.all([false, true].map(hasVoted => firestoreRunQuery(c.env, "voters", {
      where: [...where, ["hasVoted", "==", hasVoted]]
    })))).flat();
    const nowMs = Date.now();
    const writes = [];
    const missedIds = [];
    for (const v of unvoted) {
      if (["PENDING", "HISTORICAL"].includes(participation(v, scope.electionId)) && !(v.isMissed && v.missedElectionId === scope.electionId)) {
        if (!v._updateTime) return c.json({error:"Voter version unavailable."},503);
        missedIds.push(v._docId);
        writes.push(buildSetWrite(c.env, `voters/${v._docId}`, { isMissed: true, missedElectionId: scope.electionId, missedAtMs: nowMs }, {currentDocument: {updateTime: v._updateTime}}));
      }
    }
    if (writes.length > 398) return c.json({error:"Session end exceeds atomic batch limit; coordinated bulk maintenance required.",code:"ATOMIC_COMMIT_LIMIT"},409);
    if (writes.length > 0) {
      const commit = await commitAdministrativeMutation(c.env, scope, control, writes);
      const status = { electionId: scope.electionId, hasVoted: false, isMissed: true, integrityStatus: "PENDING", updatedAt: coarseMillis(nowMs) };
      c.executionCtx.waitUntil(measureBackground('/admin/session/end', async () => {
        for (let i = 0; i < missedIds.length; i += 12) {
          await Promise.all(missedIds.slice(i, i + 12).map(id =>
            publishVoterProjection(c.env, id, commit.commitTime, status).catch(() => {})));
        }
      }));
    }
    await logAdminAction(c, "SESSION_END", { count: writes.length });
    return c.json({ success: true, count: writes.length });
  });

  app.post("/admin/correct-name", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({error: "Administrative roster changes require a non-open election."}, 409);
    const body = await c.req.json().catch(() => ({}));
    const { lvn, id, newName, reason, adminOverride, overrideReason } = body;
    const electionConfig = await getUnifiedConfig(c.env);
    const regAuth = ElectionMgmt.authorizeRegistrationAction({
      config: electionConfig,
      adminOverride: adminOverride === true,
      overrideReason: overrideReason || reason || "",
      nowMs: Date.now()
    });
    if (!regAuth.allowed) return c.json({ error: regAuth.error, code: regAuth.code }, regAuth.status);
    if (regAuth.overridden) {
      await logAdminAction(c, "REGISTRATION_OVERRIDE_CORRECTION", {
        reason: sanitizeInput(overrideReason || reason || "Admin override"),
        electionId: electionConfig.electionId
      });
    }
    if ((!lvn && !id) || !newName) return c.json({ error: "Voter LVN/ID and newName are required." }, 400);
    const docId = HEX64.test(String(id || "")) ? String(id) : hashLVN(c.env, String(lvn));
    const v = await firestoreGet(c.env, `voters/${docId}`);
    if (!v) return c.json({ error: "Voter not found." }, 404);
    const cleanName = sanitizeInput(newName).toUpperCase().replace(/\s+/g, " ");
    if ((v.name || "") === cleanName) return c.json({ error: "Name is already the same." }, 409);

    const u = c.get("user");
    await commitAdministrativeMutation(c.env, scope, control, [buildSetWrite(c.env, `voters/${docId}`, { name: cleanName, nameKey: cleanName, nameCorrectedAtMs: Date.now() }, {currentDocument: {updateTime: v._updateTime}})]);
    await firestoreAdd(c.env, "nameCorrections", {
      voterId: docId,
      lvnLast4: v.lvnLast4 || "????",
      oldName: v.name || "",
      newName: cleanName,
      reason: sanitizeInput(reason || "Manual correction"),
      correctedBy: u?.email || "admin",
      createdAtMs: Date.now()
    });
    invalidate("voters:roster");
    return c.json({ success: true, voterId: docId, oldName: v.name || "", newName: cleanName });
  });

  app.get("/admin/manual-verifications", requireAuth, requireRole("admin"), async (c) => {
    const status = sanitizeInput(c.req.query("status") || "PENDING").toUpperCase();
    const list = await memo(`admin:mv:${status}`, 20_000, () => firestoreRunQuery(c.env, "manual_verifications", {
      where: [["status", "==", status]],
      limit: 100
    }));
    const items = list.map((x) => {
      const ms = toMillis(x.submittedAtMs || x.submittedAt);
      return { ...x, id: x._docId, submittedAt: ms ? new Date(ms).toISOString() : null };
    });
    items.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
    return c.json({ success: true, items });
  });

  app.post("/admin/manual-verifications/:id/approve", requireAuth, requireRole("admin"), verifyCSRF, async (c) => {
    const scope = await requireElectionScope(c.env);
    const control = await readElectionControl(c.env, scope);
    if (control.mode === "OPEN") return c.json({error: "Administrative roster changes require a non-open election."}, 409);
    const reqId = sanitizeInput(c.req.param("id") || "");
    const data = await firestoreGet(c.env, `manual_verifications/${encodeURIComponent(reqId)}`);
    if (!data?._updateTime) return c.json({ error: "Verification request not found or version unavailable." }, 404);
    if (data.status === "APPROVED") {
      return c.json({
        success: true,
        alreadyApproved: true,
        lvn: decryptLVN(c.env, data.issuedLvnEncrypted),
        accessCode: decryptAccessCode(c.env, data.issuedAccessCodeEncrypted)
      });
    }
    const body = await c.req.json().catch(() => ({}));
    const targetGrade = String(parseInt(data.grade));
    const upperSection = String(data.section || "").toUpperCase().trim();
    const cleanName = sanitizeInput(String(body.correctedName || data.name || "")).toUpperCase().trim();

    const [sectionData, gradePrefix] = await Promise.all([
      getOrGenerateCode(c.env, "section_data", `${targetGrade}_${upperSection}`),
      getOrGenerateCode(c.env, "grade_prefix", targetGrade)
    ]);

    const lvn = `${gradePrefix}${sectionData.prefix}${crypto.randomInt(1000000, 9999999)}`;
    const hashedLVN = hashLVN(c.env, lvn);
    const hashedCode = await hashPasswordPBKDF2(sectionData.access_code.toUpperCase());
    const encryptedCode = encryptAccessCode(c.env, sectionData.access_code);
    const encryptedLvn = encryptLVN(c.env, lvn);
    const u = c.get("user");

    const electionId = scope?.electionId;
    const envName = String(c.env.BILLING_ENVIRONMENT || "sandbox").toLowerCase();
    const billingStore = createFirestoreBillingStore(c.env);
    const idempotencyKey = c.req.header("x-idempotency-key") || await deriveVoterOperationId({
      environment: envName,
      institutionId: u?.institutionId || "",
      electionId,
      grade: targetGrade,
      section: upperSection,
      names: [cleanName],
      route: "manual_verification_approve",
    });
    const requestFingerprint = await computeCanonicalRequestFingerprint({
      environment: envName,
      institutionId: u?.institutionId || "",
      electionId,
      route: "manual_verification_approve",
      operation: "register_voter",
      grade: targetGrade,
      section: upperSection,
      names: [cleanName],
    });
    const billingGate = await checkElectionEntitlementGate(c.env, billingStore, {
      electionId,
      action: "register_voter",
      additionalVoters: 1,
      idempotencyKey,
      requestFingerprint,
      authUser: u,
    });
    if (!billingGate.allowed) {
      return c.json({ error: "Purchased voter capacity exceeded or entitlement inactive.", code: billingGate.code }, billingGate.status || 402);
    }
    const reservedCapacityActive = billingGate.mutated === true;
    const prefix = String(c.env.BILLING_COLLECTION_PREFIX || "billing_sandbox");
    const evidenceDocId = `${electionId}_${idempotencyKey}`;
    const approveNowMs = Date.now();

    let commitResult;
    try {
      commitResult = await commitAdministrativeMutation(c.env, scope, control, [
        buildSetWrite(c.env, `voters/${hashedLVN}`, {
          lvnEncrypted: encryptedLvn,
          lvnLast4: lvn.slice(-4),
          name: cleanName,
          nameKey: cleanName,
          grade: targetGrade,
          section: upperSection,
          code: hashedCode,
          codeHash: encryptedCode,
          hasVoted: false,
          addedAt: new Date(approveNowMs).toISOString()
        }, { merge: false, currentDocument: { exists: false } }),
        buildSetWrite(c.env, `manual_verifications/${encodeURIComponent(reqId)}`, {
          status: "APPROVED",
          approvedBy: u?.email || "admin",
          approvedAtMs: approveNowMs,
          voterId: hashedLVN,
          issuedLvnEncrypted: encryptedLvn,
          issuedAccessCodeEncrypted: encryptedCode
        }, { currentDocument: { updateTime: data._updateTime } }),
        buildSetWrite(c.env, `mutation_evidence/${evidenceDocId}`, {
          electionId,
          idempotencyKey,
          requestFingerprint,
          route: "manual_verification_approve",
          status: "COMMITTED",
          createdCount: 1,
          updatedCount: 0,
          releasedCount: 0,
          committedAtMs: approveNowMs
        }, { merge: false, currentDocument: { exists: false } })
      ]);
    } catch (mutErr) {
      if (reservedCapacityActive) {
        // HF03 RC3-005: release ONLY on authoritative confirmedNotWritten evidence
        const isConfirmedFailure = mutErr?.confirmedNotWritten === true;
        if (isConfirmedFailure) {
          await finalizeVoterCapacityLifecycle({
            store: billingStore,
            collectionPrefix: prefix,
            electionId,
            idempotencyKey,
            confirmedFailed: true,
            reason: "manual_verification_confirmed_failed",
            mutationEvidence: { route: "manual_verification_approve", status: "FAILED", failedCount: 1 },
          }).catch(() => {});
          throw mutErr;
        }
        await markReservationReconciliationRequired({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          reason: "manual_verification_outcome_unknown",
          mutationEvidence: { route: "manual_verification_approve", status: "UNKNOWN", unresolvedCount: 1 },
        }).catch(() => {});
        return c.json({
          success: false,
          error: "Approval outcome could not be confirmed; reservation retained for reconciliation.",
          code: "REGISTRATION_OUTCOME_UNKNOWN",
          operationId: idempotencyKey,
          capacityStatus: "RECONCILIATION_REQUIRED",
        }, 503);
      }
      throw mutErr;
    }

    let capacityStatus = reservedCapacityActive ? "COMMITTED" : "NOT_REQUIRED";
    if (reservedCapacityActive) {
      try {
        const fin = await finalizeVoterCapacityLifecycle({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          committedCount: 1,
          releasedCount: 0,
          unresolvedCount: 0,
          mutationEvidence: { route: "manual_verification_approve", evidenceDocId, status: "COMMITTED", createdCount: 1, commitTime: commitResult?.commitTime || null },
        });
        capacityStatus = (fin?.status === 200 && fin?.body?.state) ? fin.body.state : "RECONCILIATION_REQUIRED";
      } catch {
        capacityStatus = "RECONCILIATION_REQUIRED";
        await markReservationReconciliationRequired({
          store: billingStore,
          collectionPrefix: prefix,
          electionId,
          idempotencyKey,
          reason: "post_write_commit_failed",
          mutationEvidence: { route: "manual_verification_approve", evidenceDocId, status: "COMMITTED", createdCount: 1 },
        }).catch(() => {});
      }
    }

    await logAdminAction(c, "APPROVE_MANUAL_VERIFICATION", { verificationId: reqId, voterId: hashedLVN });
    return c.json({
      success: true,
      voterId: hashedLVN,
      name: cleanName,
      grade: targetGrade,
      section: upperSection,
      lvn,
      accessCode: sectionData.access_code,
      operationId: idempotencyKey,
      capacityStatus,
    }, capacityStatus === "RECONCILIATION_REQUIRED" ? 202 : 200);
  });

  app.post("/submit-review", requireAuth, async (c) => {
    const rl = await checkRateLimitKV(c.env, `subrev:${getClientIp(c)}`, 10, 900);
    if (rl.limited) return c.json({ error: "Too many submission attempts. Please wait." }, 429);

    const body = await c.req.json().catch(() => ({}));
    const u = c.get("user");
    const submitToken = c.req.header("x-submit-token") || body._submitToken;
    if (!verifySubmitToken(c.env, submitToken, u?.jti)) {
      return c.json({ error: "Unauthorized: Invalid session token." }, 403);
    }

    const grade = sanitizeInput(body.grade || "");
    const section = sanitizeInput(body.section || "");
    const encoder = sanitizeInput(body.encoder || "");
    const names = Array.isArray(body.names) ? body.names.map((n) => sanitizeInput(n)) : [];
    if (!grade || Number.isNaN(parseInt(grade))) return c.json({ error: "Invalid grade value." }, 400);
    if (!section.trim()) return c.json({ error: "Section is required." }, 400);
    if (!encoder.trim()) return c.json({ error: "Encoder name is required." }, 400);

    const settingsDoc = await firestoreGet(c.env, "settings/electionStatus");
    if (settingsDoc?.submissionTimer) {
      const deadlineMs = toMillis(settingsDoc.submissionTimer);
      if (deadlineMs && Date.now() > deadlineMs) {
        return c.json({ error: "SESSION_EXPIRED", message: "The submission deadline has passed." }, 403);
      }
    }

    const now = new Date();
    const currentYear = now.getFullYear();
    const startYear = now.getMonth() < 5 ? currentYear - 1 : currentYear;
    const sy = `${startYear}-${startYear + 1}`;
    const cleanSection = section.toUpperCase();
    await firestoreAdd(c.env, `forms/${sy}/submissions`, {
      grade: String(grade),
      section: cleanSection,
      encoder,
      names: names.map((n) => n.toUpperCase()),
      status: "PENDING",
      submittedAtMs: Date.now(),
      schoolYear: sy
    });
    return c.json({ success: true, message: `List for Grade ${grade} - ${cleanSection} (S.Y. ${sy}) submitted for verification.` });
  });
}
