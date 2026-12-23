import { bindingCall, countResource, rtdbFetch, trackedFetch, readRtdbJson } from "./read-telemetry.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { trackedRead } from "./read-telemetry.js";
import { markQuotaExhausted, recordFirestoreRead } from "./cache.js";

function makeFirestoreError(status, data, fallbackMsg) {
  const msg = data?.[0]?.error?.message || data?.error?.message || fallbackMsg;
  const errStatus = String(data?.[0]?.error?.status || data?.error?.status || "");
  const err = new Error(msg);
  if (status === 429 || errStatus === "RESOURCE_EXHAUSTED" || /quota\s*exceeded|resource_exhausted/i.test(String(msg))) {
    err.code = "QUOTA_EXCEEDED";
    err.httpStatus = 503;
    markQuotaExhausted(60_000);
  }
  return err;
}
// Zero-dependency Firebase REST + Web Crypto helper for Cloudflare Workers
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function b64url(input) {
  const bytes = input instanceof Uint8Array ? input : textEncoder.encode(String(input));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemToArrayBuffer(pem) {
  const raw = String(pem || "").trim().replace(/^["']|["']$/g, "");
  if (!raw) throw new Error("FIREBASE_PRIVATE_KEY is missing or empty");
  const clean = raw
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/[^A-Za-z0-9+/=]/g, "");
  if (!clean) throw new Error("FIREBASE_PRIVATE_KEY contains no valid base64 key data");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function signJwtHS256(payload, secret, expiresInSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + expiresInSeconds }));
  const data = `${header}.${body}`;
  const key = await crypto.subtle.importKey("raw", textEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(data));
  return `${data}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyJwtHS256(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("Malformed token");
  const [header, body, sig] = parts;
  const key = await crypto.subtle.importKey("raw", textEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sig), textEncoder.encode(`${header}.${body}`));
  if (!ok) throw new Error("Invalid token signature");
  const payload = JSON.parse(textDecoder.decode(b64urlDecode(body)));
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error("Token expired");
  return payload;
}

const oauthContext = new AsyncLocalStorage();
export function withOAuthContext(fn) { return oauthContext.run(new Map(), fn); }
export async function getGoogleAccessToken(env, extraScopes = []) {
  const context = oauthContext.getStore();
  if (!context) return loadGoogleAccessToken(env, extraScopes);
  const key = JSON.stringify([env.FIREBASE_PROJECT_ID, env.FIREBASE_CLIENT_EMAIL, extraScopes]);
  if (context.has(key)) return context.get(key);
  const pending = loadGoogleAccessToken(env, extraScopes);
  context.set(key, pending);
  try { return await pending; }
  catch (error) { context.delete(key); throw error; }
}
const oauthMemCache = new Map();
const idTokenMemCache = new Map();
const ID_TOKEN_CACHE_MAX_ENTRIES = 500;
const ID_TOKEN_CACHE_TTL_MS = 60_000;

async function sha256HexLocal(str) {
  const buf = await crypto.subtle.digest("SHA-256", textEncoder.encode(String(str || "")));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function clearFirebaseAuthCaches() {
  oauthMemCache.clear();
  idTokenMemCache.clear();
}

async function loadGoogleAccessToken(env, extraScopes = []) {
  const scopeKey = extraScopes.length ? [...extraScopes].sort().join(",") : "default";
  const projectKey = String(env.FIREBASE_PROJECT_ID || "unknown");
  const emailKey = String(env.FIREBASE_CLIENT_EMAIL || "unknown");
  const envKey = String(env.PADDLE_ENVIRONMENT || env.NODE_ENV || "default");
  const cacheKey = `google_oauth:${envKey}:${projectKey}:${emailKey}:${scopeKey}`;
  const nowMs = Date.now();
  const memHit = oauthMemCache.get(cacheKey);
  if (memHit && memHit.expiresAtMs > nowMs + 60_000) return memHit.token;
  if (env.EBOTO_CACHE) {
    const cached = await bindingCall(env.EBOTO_CACHE, 'kv', 'get', cacheKey);
    if (cached) {
      oauthMemCache.set(cacheKey, { token: cached, expiresAtMs: nowMs + 240_000 });
      return cached;
    }
  }
  const scopes = [
    "https://www.googleapis.com/auth/datastore",
    "https://www.googleapis.com/auth/firebase.database",
    "https://www.googleapis.com/auth/identitytoolkit",
    "https://www.googleapis.com/auth/userinfo.email",
    ...extraScopes
  ];
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL,
    scope: scopes.join(" "),
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));
  const unsigned = `${header}.${claim}`;
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(env.FIREBASE_PRIVATE_KEY),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, textEncoder.encode(unsigned));
  const assertion = `${unsigned}.${b64url(new Uint8Array(sig))}`;
  const res = await trackedFetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`Google OAuth failed: ${data.error_description || data.error || res.status}`);
  const ttlSec = Math.max(60, Math.min(3000, Number(data.expires_in || 3600) - 600));
  oauthMemCache.set(cacheKey, { token: data.access_token, expiresAtMs: Date.now() + ttlSec * 1000 });
  if (env.EBOTO_CACHE) await bindingCall(env.EBOTO_CACHE, 'kv', 'put', cacheKey, data.access_token, { expirationTtl: ttlSec });
  return data.access_token;
}

// --- Firebase Auth REST Helpers ---
export async function verifyFirebaseIdToken(env, idToken, { requireFresh = false, maxAuthAgeSec = null, nowMs = Date.now(), timeoutMs = 3000 } = {}) {
  const apiKey = env.FIREBASE_API_KEY;
  if (!apiKey) throw new Error("FIREBASE_API_KEY is required");
  const rawToken = String(idToken || "").trim();
  const parts = rawToken.split(".");
  if (parts.length !== 3 || !rawToken) throw new Error("Malformed Firebase ID token");

  let jwtClaims;
  try {
    jwtClaims = JSON.parse(textDecoder.decode(b64urlDecode(parts[1])));
  } catch {
    throw new Error("Malformed Firebase ID token claims");
  }

  const nowSec = Math.floor(nowMs / 1000);
  const projectId = String(env.FIREBASE_PROJECT_ID || "").trim();
  if (projectId) {
    const expectedIss = `https://securetoken.google.com/${projectId}`;
    if (jwtClaims.iss !== expectedIss) throw new Error("FIREBASE_TOKEN_INVALID_ISS");
    if (jwtClaims.aud !== projectId) throw new Error("FIREBASE_TOKEN_INVALID_AUD");
  }
  if (!Number.isFinite(jwtClaims.exp) || jwtClaims.exp <= nowSec) {
    throw new Error("FIREBASE_TOKEN_EXPIRED");
  }
  if (typeof jwtClaims.sub !== "string" || !jwtClaims.sub.trim() || jwtClaims.sub.length > 128) {
    throw new Error("FIREBASE_TOKEN_INVALID_SUB");
  }
  if (maxAuthAgeSec !== null) {
    const authTime = Number(jwtClaims.auth_time);
    if (!Number.isFinite(authTime) || (nowSec - authTime) > Number(maxAuthAgeSec)) {
      throw new Error("FIREBASE_REAUTH_REQUIRED");
    }
  }

  // Bounded short-lived token cache (<= 60s), bypassed on high-risk requireFresh/reauth checks
  const canUseCache = !requireFresh && maxAuthAgeSec === null;
  const cacheKey = canUseCache ? `${projectId}:${await sha256HexLocal(rawToken)}` : null;
  if (canUseCache && cacheKey) {
    const hit = idTokenMemCache.get(cacheKey);
    if (hit && hit.expiresAtMs > nowMs && hit.identity.tokenExp > nowSec) {
      return hit.identity;
    }
  }

  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  // Note: NEVER send an undefined Authorization bearer header here; idToken travels in POST body.
  const res = await trackedFetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: rawToken }),
    ...(signal ? { signal } : {})
  });
  const data = await res.json();
  const user = data?.users?.[0];
  if (!res.ok || !user) throw new Error(data?.error?.message || "Invalid Firebase ID token");
  if (user.disabled === true) throw new Error("Account disabled");
  if (String(user.localId) !== jwtClaims.sub) throw new Error("FIREBASE_TOKEN_SUB_MISMATCH");
  if (user.validSince && jwtClaims.auth_time && Number(jwtClaims.auth_time) < Number(user.validSince)) {
    throw new Error("Token has been revoked");
  }

  let claims = {};
  try { claims = user.customAttributes ? JSON.parse(user.customAttributes) : {}; } catch {}
  // Strict allowlist mapping — NEVER spread arbitrary ...claims
  const identity = Object.freeze({
    uid: String(user.localId),
    email: user.email ? String(user.email) : "",
    emailVerified: user.emailVerified === true,
    disabled: user.disabled === true,
    displayName: user.displayName ? String(user.displayName) : "",
    auth_time: Number.isFinite(jwtClaims.auth_time) ? jwtClaims.auth_time : null,
    authTime: Number.isFinite(jwtClaims.auth_time) ? jwtClaims.auth_time : null,
    tokenExp: jwtClaims.exp,
    role: typeof claims.role === "string" ? claims.role : undefined,
    institutionId: typeof claims.institutionId === "string" ? claims.institutionId : undefined,
    roleExpiresAt: Number.isFinite(Number(claims.roleExpiresAt)) ? Number(claims.roleExpiresAt) : undefined,
    firebase: jwtClaims.firebase || null
  });

  if (canUseCache && cacheKey) {
    if (idTokenMemCache.size >= ID_TOKEN_CACHE_MAX_ENTRIES) {
      const oldestKey = idTokenMemCache.keys().next().value;
      if (oldestKey) idTokenMemCache.delete(oldestKey);
    }
    const expCapMs = Math.min(nowMs + ID_TOKEN_CACHE_TTL_MS, jwtClaims.exp * 1000);
    idTokenMemCache.set(cacheKey, { identity, expiresAtMs: expCapMs });
  }
  return identity;
}

export async function firebaseListUsers(env, maxResults = 100) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts:batchGet?maxResults=${maxResults}`;
  const res = await trackedFetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Failed to list Firebase users");
  return (data.users || []).map((u) => {
    let customClaims = {};
    try { customClaims = u.customAttributes ? JSON.parse(u.customAttributes) : {}; } catch {}
    return { uid: u.localId, email: u.email || "", displayName: u.displayName || "", disabled: u.disabled === true, customClaims };
  });
}

export async function firebaseGetUserByEmail(env, email) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts:lookup`;
  const res = await trackedFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email: [email] })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Failed to lookup user");
  const u = data?.users?.[0];
  if (!u) return null;
  let customClaims = {};
  try { customClaims = u.customAttributes ? JSON.parse(u.customAttributes) : {}; } catch {}
  return { uid: u.localId, email: u.email || "", displayName: u.displayName || "", disabled: u.disabled === true, customClaims };
}

export async function firebaseSetCustomClaims(env, uid, claims) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts:update`;
  const res = await trackedFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: uid, customAttributes: JSON.stringify(claims || {}) })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Failed to set custom claims");
  return data;
}

export async function firebaseCreateUser(env, { email, password, displayName }) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts`;
  const body = { email, password, emailVerified: true };
  if (displayName) body.displayName = displayName;
  const res = await trackedFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Failed to create user");
  return { uid: data.localId, email: data.email };
}

export async function firebaseUpdateUser(env, uid, { password, displayName, emailVerified }) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts:update`;
  const body = { localId: uid };
  if (password !== undefined) body.password = password;
  if (displayName !== undefined) body.displayName = displayName;
  if (emailVerified !== undefined) body.emailVerified = emailVerified;
  const res = await trackedFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || "Failed to update user");
  return { uid: data.localId, email: data.email };
}

export async function firebaseDeleteUser(env, uid) {
  const token = await getGoogleAccessToken(env);
  const url = `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/accounts:delete`;
  const res = await trackedFetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: uid })
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error?.message || "Failed to delete user");
  }
}

// --- Firestore REST Value Conversion ---
export function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  if (typeof val === "string") return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
  if (typeof val === "object") {
    if (typeof val._seconds === "number") {
      return { timestampValue: new Date(val._seconds * 1000 + Math.floor((val._nanoseconds || 0) / 1e6)).toISOString() };
    }
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFirestoreValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFirestoreValue);
  if ("mapValue" in v) return fromFirestoreDoc({ fields: v.mapValue.fields || {} });
  return null;
}

export function fromFirestoreDoc(doc) {
  const out = {};
  const fields = doc?.fields || {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromFirestoreValue(v);
  if (doc?.name) out._docId = doc.name.split("/").pop();
  if (doc?.updateTime) out._updateTime = doc.updateTime;
  return out;
}

export function firestoreDocName(env, docPath) {
  return `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${String(docPath).replace(/^\/+/, "")}`;
}

function firestoreBase(env) {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents`;
}

function normalizeSnapshotTime(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!m || !Number.isFinite(Date.parse(value))) return null;
  const frac = (m[2] || "").padEnd(9,"0");
  if (frac.slice(6)!=="000") return null;
  return `${m[1]}.${frac.slice(0,6)}Z`;
}

export async function firestoreList(env, collection, pageSize = 300, { readTime, raw = false } = {}) {
  if (readTime) return listAtReadTime(env, collection, pageSize, readTime, raw);
  const token = await getGoogleAccessToken(env);
  const docs = [];
  let pageToken = "";
  const seenPageTokens = new Set();
  do {
    const url = `${firestoreBase(env)}/${collection}?pageSize=${pageSize}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await trackedRead("list", url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json();
    if (!res.ok) throw makeFirestoreError(res.status, data, `Firestore list ${collection} failed`);
    const batch = data.documents || [];
    recordFirestoreRead(Math.max(1, batch.length));
    for (const doc of batch) docs.push(raw ? doc : fromFirestoreDoc(doc));
    pageToken = data.nextPageToken || "";
    if (pageToken) { if (typeof pageToken!=="string" || seenPageTokens.has(pageToken)) throw new Error("Invalid snapshot page token"); seenPageTokens.add(pageToken); }
  } while (pageToken);
  return docs;
}

// Opt-in observer on a private billing environment. No document identifiers or payloads.
function persistence(env, name, n = 1) {
  const observe = env[Symbol.for("eboto.billing.persistence")];
  if (!observe) return;
  try { observe(name, n); } catch {}
  try { countResource("billing." + name, n); } catch {}
}

export async function firestoreGet(env, docPath, { readTime, raw = false } = {}) {
  if (readTime) {
    const [row] = await batchGet(env, [docPath], readTime);
    if (row.missing === firestoreDocName(env, docPath)) return null;
    if (row.found?.name !== firestoreDocName(env, docPath)) throw new Error("Invalid snapshot document");
    return raw ? row.found : fromFirestoreDoc(row.found);
  }
  const token = await getGoogleAccessToken(env);
  persistence(env, "readRequests");
  const res = await trackedRead("get", `${firestoreBase(env)}/${docPath}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) { recordFirestoreRead(1); return null; }
  const data = await res.json();
  if (!res.ok) throw makeFirestoreError(res.status, data, `Firestore get ${docPath} failed`);
  recordFirestoreRead(1);
  persistence(env, "documentsReturned");
  return raw ? data : fromFirestoreDoc(data);
}

async function batchGet(env, paths, readTime) {
  const token = await getGoogleAccessToken(env);
  const documents = paths.map(path => firestoreDocName(env, path));
  const res = await trackedRead("batchGet", `${firestoreBase(env)}:batchGet`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ documents, ...(readTime ? { readTime } : {}) })
  });
  const rows = await res.json();
  if (!res.ok) throw makeFirestoreError(res.status, rows, "Snapshot read failed");
  recordFirestoreRead(paths.length);
  if (!Array.isArray(rows) || rows.length !== paths.length ||
      rows.some(row => !normalizeSnapshotTime(row?.readTime) ||
        (readTime && normalizeSnapshotTime(row.readTime) !== normalizeSnapshotTime(readTime)))) {
    throw new Error("Invalid snapshot response");
  }
  return rows;
}

// Obtain a server-assigned point-in-time snapshot from a single batchGet.
export async function firestoreSnapshotAnchor(env, docPath, { allowMissing = false } = {}) {
  const [row] = await batchGet(env, [docPath]);
  if (allowMissing && row.missing === firestoreDocName(env, docPath)) return { document: null, readTime: normalizeSnapshotTime(row.readTime) };
  if (row.found?.name !== firestoreDocName(env, docPath)) throw new Error("Snapshot anchor unavailable");
  return { document: fromFirestoreDoc(row.found), readTime: normalizeSnapshotTime(row.readTime) };
}

async function listAtReadTime(env, path, pageSize, readTime, raw) {
  const token = await getGoogleAccessToken(env);
  const parts = path.split("/");
  const collectionId = parts.pop();
  const parent = [firestoreBase(env), ...parts].join("/");
  const prefix = firestoreDocName(env, path) + "/";
  const docs = [];
  let cursor;
  for (;;) {
    const res = await trackedRead("query", `${parent}:runQuery`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        readTime,
        structuredQuery: {
          from: [{ collectionId }],
          orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
          limit: pageSize,
          ...(cursor ? { startAt: { before: false, values: [{ referenceValue: cursor }] } } : {})
        }
      })
    });
    const rows = await res.json();
    if (!res.ok) throw makeFirestoreError(res.status, rows, `Snapshot list ${path} failed`);
    assertSnapshotQuery(rows, readTime);
    const batch = rows.filter(row => row.document).map(row => row.document);
    recordFirestoreRead(Math.max(1, batch.length));
    for (const doc of batch) {
      if (!doc.name?.startsWith(prefix) || !doc.fields || cursor === doc.name) throw new Error("Invalid snapshot document");
      docs.push(raw ? doc : fromFirestoreDoc(doc));
    }
    if (batch.length < pageSize) return docs;
    cursor = batch.at(-1).name;
  }
}

function assertSnapshotQuery(rows, readTime) {
  if (!Array.isArray(rows) || !rows.some(row => row?.readTime) ||
      rows.some(row => !row || row.error || row.skippedResults > 0 ||
        (row.readTime && normalizeSnapshotTime(row.readTime) !== normalizeSnapshotTime(readTime)))) {
    throw new Error("Invalid snapshot query response");
  }
}

export async function firestoreGetAll(env, docPaths) {
  if (!docPaths || docPaths.length === 0) return [];
  const token = await getGoogleAccessToken(env);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents:batchGet`;
  const res = await trackedRead("batchGet", url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ documents: docPaths.map((p) => firestoreDocName(env, p)) })
  });
  const data = await res.json();
  if (!res.ok) throw makeFirestoreError(res.status, data, "Firestore batchGet failed");
  const arr = Array.isArray(data) ? data : [];
  recordFirestoreRead(Math.max(1, arr.length));
  return arr.map((entry) => (entry.found ? fromFirestoreDoc(entry.found) : null));
}

export async function firestoreAdd(env, collection, obj) {
  const token = await getGoogleAccessToken(env);
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) if (v !== undefined) fields[k] = toFirestoreValue(v);
  const res = await trackedFetch(`${firestoreBase(env)}/${collection}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Firestore add ${collection} failed`);
  countResource('firestoreWrites');
  return fromFirestoreDoc(data);
}

export async function firestoreSet(env, docPath, obj, merge = true) {
  const token = await getGoogleAccessToken(env);
  const fields = {};
  const maskParams = [];
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
      maskParams.push(`updateMask.fieldPaths=${encodeURIComponent(k)}`);
    }
  }
  const qs = merge && maskParams.length ? `?${maskParams.join("&")}` : "";
  const res = await trackedFetch(`${firestoreBase(env)}/${docPath}${qs}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Firestore set ${docPath} failed`);
  countResource('firestoreWrites');
  return fromFirestoreDoc(data);
}

export async function firestoreDelete(env, docPath) {
  const token = await getGoogleAccessToken(env);
  const res = await trackedFetch(`${firestoreBase(env)}/${docPath}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.ok) countResource('firestoreDeletes');
  if (!res.ok && res.status !== 404) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error?.message || `Firestore delete ${docPath} failed`);
  }
}

// Atomic batch commit (up to 500 writes per call) with optional preconditions & field deletes
export async function firestoreCommit(env, writes) {
  if (!writes || writes.length === 0) return [];
  const token = await getGoogleAccessToken(env);
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/(default)/documents:commit`;
  const results = [];
  for (let i = 0; i < writes.length; i += 400) {
    const chunk = writes.slice(i, i + 400);
    countResource("firestoreCommitAttempts");
    countResource("firestoreCommitMutationAttempts", chunk.length);
    const body = JSON.stringify({ writes: chunk });
    persistence(env, "commitRequests");
    persistence(env, "submittedMutations", chunk.length);
    let data;
    let rejected = false;
    try {
      const res = await trackedFetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body
      });
      rejected = [400,401,403,404,409,412,413,422,429].includes(res.status);
      data = await res.json();
      if (!res.ok) {
        const err = new Error(data?.error?.message || "Firestore commit failed");
        err.status = data?.error?.status || res.status;
        throw err;
      }
    } catch (error) {
      persistence(env, rejected ? "rejectedMutations" : "ambiguousMutations", chunk.length);
      if (!rejected) persistence(env, "ambiguousCommits");
      throw error;
    }
    persistence(env, "confirmedMutations", chunk.length);
    for (const write of chunk) {
      if (write.delete) countResource('firestoreDeletes');
      else if (write.update || write.transform) countResource('firestoreWrites');
    }
    if (Array.isArray(data.writeResults)) results.push(...data.writeResults);
    results.commitTime = data.commitTime;
  }
  return results;
}

export function buildSetWrite(env, docPath, obj, { merge = true, currentDocument = null, deleteFields = [] } = {}) {
  const fields = {};
  const fieldPaths = [];
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
      fieldPaths.push(k);
    }
  }
  for (const df of deleteFields) {
    if (!fieldPaths.includes(df)) fieldPaths.push(df);
  }
  const write = {
    update: { name: firestoreDocName(env, docPath), fields }
  };
  if (merge && fieldPaths.length > 0) {
    write.updateMask = { fieldPaths };
  }
  if (currentDocument) write.currentDocument = currentDocument;
  return write;
}

export function buildDeleteWrite(env, docPath, currentDocument = null) {
  const write = { delete: firestoreDocName(env, docPath) };
  if (currentDocument) write.currentDocument = currentDocument;
  return write;
}

const FIRESTORE_OP_MAP = {
  "==": "EQUAL",
  "=": "EQUAL",
  "!=": "NOT_EQUAL",
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  "array-contains": "ARRAY_CONTAINS",
  "in": "IN",
  "not-in": "NOT_IN",
  "array-contains-any": "ARRAY_CONTAINS_ANY"
};

function buildFieldFilter(clause) {
  const fieldPath = Array.isArray(clause) ? clause[0] : clause.field;
  const rawOp = Array.isArray(clause) ? clause[1] : clause.op;
  const val = Array.isArray(clause) ? clause[2] : clause.value;
  const op = FIRESTORE_OP_MAP[String(rawOp || "").toLowerCase()] || String(rawOp || "EQUAL");
  return {
    fieldFilter: { field: { fieldPath }, op, value: toFirestoreValue(val) }
  };
}

function buildWhereClause(where = []) {
  if (!Array.isArray(where) || where.length === 0) return undefined;
  if (where.length === 1) return buildFieldFilter(where[0]);
  return {
    compositeFilter: {
      op: "AND",
      filters: where.map(buildFieldFilter)
    }
  };
}

export async function firestoreRunQuery(env, collectionId, { where = [], orderBy = [], limit = null, startAfter = null, startAfterDocument = null, parentPath = "", readTime = null } = {}) {
  const token = await getGoogleAccessToken(env);
  const parent = parentPath
    ? `${firestoreBase(env)}/${String(parentPath).replace(/^\/+/, "")}`
    : firestoreBase(env);
  const structuredQuery = {
    from: [{ collectionId }]
  };
  const whereClause = buildWhereClause(where);
  if (whereClause) structuredQuery.where = whereClause;
  if (orderBy.length > 0) {
    structuredQuery.orderBy = orderBy.map((o) => {
      const fieldPath = Array.isArray(o) ? o[0] : o.field;
      const direction = (Array.isArray(o) ? o[1] : o.direction) || "ASCENDING";
      return { field: { fieldPath }, direction };
    });
  }
  if (startAfter && Array.isArray(startAfter)) {
    const values = startAfter.map(toFirestoreValue);
    if (startAfterDocument) values.push({ referenceValue: firestoreDocName(env, startAfterDocument) });
    structuredQuery.startAt = { values, before: false };
  }
  if (limit != null) structuredQuery.limit = limit;

  persistence(env, "queryRequests");
  const res = await trackedRead("query", `${parent}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery, ...(readTime ? { readTime } : {}) })
  });
  const data = await res.json();
  if (!res.ok) throw makeFirestoreError(res.status, data, `Firestore query ${collectionId} failed`);
  if (readTime) assertSnapshotQuery(data, readTime);
  const rows = (Array.isArray(data) ? data : []).filter((r) => r.document).map((r) => fromFirestoreDoc(r.document));
  persistence(env, "queryDocuments", rows.length);
  recordFirestoreRead(Math.max(1, rows.length));
  return rows;
}

export async function firestoreCount(env, collectionId, where = []) {
  const token = await getGoogleAccessToken(env);
  const structuredQuery = { from: [{ collectionId }] };
  const whereClause = buildWhereClause(where);
  if (whereClause) structuredQuery.where = whereClause;
  const res = await trackedRead("count", `${firestoreBase(env)}:runAggregationQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      structuredAggregationQuery: {
        structuredQuery,
        aggregations: [{ alias: "cnt", count: {} }]
      }
    })
  });
  const data = await res.json();
  if (!res.ok) throw makeFirestoreError(res.status, data, `Firestore count ${collectionId} failed`);
  recordFirestoreRead(1);
  const val = data?.[0]?.result?.aggregateFields?.cnt?.integerValue;
  return Number(val || 0);
}

export async function firestoreDeleteCollection(env, collectionPath) {
  const docs = await firestoreList(env, collectionPath, 300);
  if (docs.length === 0) return 0;
  const writes = docs.map((d) => buildDeleteWrite(env, `${collectionPath}/${d._docId}`));
  await firestoreCommit(env, writes);
  return docs.length;
}

function rtdbUrl(env, path) {
  const base = String(env.FIREBASE_DATABASE_URL || `https://${env.FIREBASE_PROJECT_ID}-default-rtdb.asia-southeast1.firebasedatabase.app`).replace(/\/+$/, "");
  return `${base}/${String(path || "").replace(/^\/+/, "")}.json`;
}

export async function rtdbGet(env, path) {
  const token = await getGoogleAccessToken(env);
  const res = await rtdbFetch(rtdbUrl(env, path), { headers: { "Authorization": `Bearer ${token}` } });
  if (!res.ok) throw new Error(`RTDB get ${path} failed (${res.status})`);
  return readRtdbJson(res);
}

export async function rtdbSet(env, path, data) {
  const token = await getGoogleAccessToken(env);
  const res = await rtdbFetch(rtdbUrl(env, path), {
    method: "PUT",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`RTDB set ${path} failed (${res.status})`);
  return readRtdbJson(res);
}

export async function rtdbUpdate(env, path, data) {
  const token = await getGoogleAccessToken(env);
  const res = await rtdbFetch(rtdbUrl(env, path), {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
    body: JSON.stringify(data)
  });
  if (!res.ok) throw new Error(`RTDB update ${path} failed (${res.status})`);
  return readRtdbJson(res);
}

export async function rtdbRemove(env, path) {
  const token = await getGoogleAccessToken(env);
  const res = await rtdbFetch(rtdbUrl(env, path), {
    method: "DELETE",
    headers: { "Authorization": `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(`RTDB delete ${path} failed (${res.status})`);
}

// Atomic RTDB compare-and-swap via ETag
export async function rtdbTransaction(env, path, updater, maxRetries = 5) {
  const token = await getGoogleAccessToken(env);
  const url = rtdbUrl(env, path);
  for (let i = 0; i < maxRetries; i++) {
    countResource('rtdbTransactionAttempts');
    if (i > 0) countResource('rtdbTransactionRetries');
    const getRes = await rtdbFetch(url, { headers: { "X-Firebase-ETag": "true", "Authorization": `Bearer ${token}` } });
    if (!getRes.ok) throw new Error(`RTDB tx get ${path} failed (${getRes.status})`);
    const etag = getRes.headers.get("ETag");
    if (!etag) throw new Error(`RTDB transaction ETag missing on ${path}`);
    const curVal = await readRtdbJson(getRes);
    const nextVal = updater(curVal);
    if (Object.is(nextVal, curVal)) return curVal;
    const putRes = await rtdbFetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": etag, "Authorization": `Bearer ${token}` },
      body: JSON.stringify(nextVal)
    });
    if (putRes.ok) return readRtdbJson(putRes);
    if (putRes.status !== 412) throw new Error(`RTDB tx put ${path} failed (${putRes.status})`);
  }
  throw new Error(`RTDB transaction contention on ${path}`);
}
