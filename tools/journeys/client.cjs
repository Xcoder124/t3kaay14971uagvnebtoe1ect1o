(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory(root);
    else root.EBotoQr = factory(root);
})(typeof self !== 'undefined' ? self : globalThis, function (G) {
    'use strict';

    var SCHEMA = 3, PREFIX = 'EBOTO-RECOVERY:', CRED_LEN = 54, SIG_LEN = 64;
    var POS_ORDER = ['president', 'vp', 'secretary', 'treasurer', 'auditor', 'pio', 'protocol'];
    var REP_BASE = 0x10, DB_NAME = 'eboto_recovery', DB_VER = 1;
    var STATES = { PENDING: 'PENDING', QR_READY: 'QR_READY', SUBMITTED: 'SUBMITTED', REJECTED: 'REJECTED', EXPIRED: 'EXPIRED', SUPERSEDED: 'SUPERSEDED' };

    function subtle() { var c = G.crypto || (typeof require === 'function' ? require('crypto').webcrypto : null); if (!c || !c.subtle) throw new Error('WEBCRYPTO_UNAVAILABLE'); return c.subtle; }
    function rnd(n) { var u = new Uint8Array(n); (G.crypto || require('crypto').webcrypto).getRandomValues(u); return u; }
    function concat() { var n = 0, i, a = arguments; for (i = 0; i < a.length; i++) n += a[i].length; var o = new Uint8Array(n), p = 0; for (i = 0; i < a.length; i++) { o.set(a[i], p); p += a[i].length; } return o; }
    function u32(n) { var b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0, false); return b; }
    function u16(n) { var b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, false); return b; }
    function toHex(u) { var s = ''; for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16); return s; }
    function fromHex(h) { var u = new Uint8Array(h.length / 2); for (var i = 0; i < u.length; i++) u[i] = parseInt(h.substr(i * 2, 2), 16); return u; }
    function b64u(u) { var s = ''; for (var i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return (G.btoa ? G.btoa(s) : Buffer.from(s, 'binary').toString('base64')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
    function unb64u(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var bin = G.atob ? G.atob(s) : Buffer.from(s, 'base64').toString('binary'); var u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
    var enc = function (s) { return new TextEncoder().encode(s); };

    /* ---------------------------------------------------------------- storage */
    function createMemoryBackend() {
        var m = {};
        return {
            name: 'memory', durable: false,
            get: async function (s, k) { return (m[s] && m[s][k]) || null; },
            put: async function (s, k, v) { (m[s] = m[s] || {})[k] = v; },
            del: async function (s, k) { if (m[s]) delete m[s][k]; },
            all: async function (s) { return Object.keys(m[s] || {}).map(function (k) { return m[s][k]; }); }
        };
    }
    function createIdbBackend(sessionId) {
        var dbp = null;
        function open() {
            if (dbp) return dbp;
            dbp = new Promise(function (res, rej) {
                var idb = G.indexedDB; if (!idb) return rej(new Error('IDB_UNAVAILABLE'));
                var r; try { r = idb.open(sessionId ? DB_NAME + "-" + sessionId : DB_NAME, DB_VER); } catch (e) { return rej(e); }
                r.onupgradeneeded = function () { var d = r.result; ['keys', 'records', 'credentials'].forEach(function (n) { if (!d.objectStoreNames.contains(n)) d.createObjectStore(n); }); };
                r.onsuccess = function () { res(r.result); };
                r.onerror = function () { dbp = null; rej(r.error || new Error('IDB_OPEN_FAILED')); };
                r.onblocked = function () { dbp = null; rej(new Error('IDB_BLOCKED')); };
            });
            return dbp;
        }
        function run(store, mode, fn) {
            return open().then(function (db) {
                return new Promise(function (res, rej) {
                    var tx = db.transaction(store, mode), out;
                    tx.oncomplete = function () { res(out); };
                    tx.onerror = tx.onabort = function () { rej(tx.error || new Error('IDB_TX_FAILED')); };
                    out = fn(tx.objectStore(store), function (v) { out = v; });
                });
            });
        }
        function req(r, set) { r.onsuccess = function () { set(r.result); }; }
        return {
            name: 'indexeddb', durable: true,
            get: function (s, k) { return run(s, 'readonly', function (st, set) { req(st.get(k), set); }).then(function (v) { return v === undefined ? null : v; }); },
            put: function (s, k, v) { return run(s, 'readwrite', function (st) { st.put(v, k); }); },
            del: function (s, k) { return run(s, 'readwrite', function (st) { st.delete(k); }); },
            all: function (s) { return run(s, 'readonly', function (st, set) { req(st.getAll(), set); }).then(function (v) { return v || []; }); }
        };
    }

    /** Verifies the backend really persists (write -> read back -> delete). Never promise recovery without this. */
    async function probeStorage(be) {
        try {
            var k = 'probe-' + toHex(rnd(6));
            await be.put('records', k, { probe: true });
            var r = await be.get('records', k);
            await be.del('records', k);
            return !!(r && r.probe === true);
        } catch (e) { return false; }
    }

    /* ----------------------------------------------------------- device keys */
    /** Non-extractable keys: ECDSA (device binding) + AES-GCM (at-rest sealing of the ballot). */
    async function ensureDeviceKeys(be) {
        var sign = await be.get('keys', 'device-sign'), seal = await be.get('keys', 'device-seal');
        if (!sign) {
            sign = await subtle().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
            await be.put('keys', 'device-sign', sign);
        }
        if (!seal) {
            seal = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
            await be.put('keys', 'device-seal', seal);
        }
        var raw = new Uint8Array(await subtle().exportKey('raw', sign.publicKey));
        return { sign: sign, seal: seal, devicePubRaw: raw, devicePubB64u: b64u(raw) };
    }

    /* ------------------------------------------------------------- credential */
    function parseCredential(credB64u) {
        var b = unb64u(credB64u);
        if (b.length !== CRED_LEN + SIG_LEN || b[0] !== 1) throw new Error('BAD_CREDENTIAL');
        var dv = new DataView(b.buffer, b.byteOffset);
        return { bytes: b, kid: toHex(b.subarray(1, 5)), eid: toHex(b.subarray(5, 13)), cid: toHex(b.subarray(13, 29)), devh: toHex(b.subarray(29, 45)), credIat: dv.getUint32(45, false), credExp: dv.getUint32(49, false), flags: b[53] };
    }

    /**
     * Ask the server for a recovery credential bound to THIS device key. Must be called while online
     * (e.g. at ballot entry). Idempotent server-side: the same credential comes back until it expires.
     */
    async function fetchCredential(be, opts) {
        var keys = await ensureDeviceKeys(be);
        var res = await (opts.fetch || G.fetch)(opts.apiBase + '/recovery/credential', {
            method: 'POST', credentials: 'include', headers: Object.assign({ 'Content-Type': 'application/json', 'Accept': 'application/json' }, opts.headers || {}),
            body: JSON.stringify({ devicePub: keys.devicePubB64u, candidateVersion: opts.candidateVersion })
        });
        var data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.credential || data.candidateVersion !== opts.candidateVersion) { var e = new Error(data.errorCode || ('CRED_HTTP_' + res.status)); e.body = data; throw e; }
        var c = parseCredential(data.credential);
        var rec = { cid: c.cid, kid: c.kid, candidateVersion: data.candidateVersion, credential: data.credential, encPub: data.encPub, eid: data.eid, expiresAtMs: c.credExp * 1000, packageTtlMs: data.packageTtlMs || 900000, fetchedAtMs: (opts.now || Date.now)(), skewMs: data.serverTimeMs ? data.serverTimeMs - (opts.now || Date.now)() : 0 };
        await be.put('credentials', 'current', rec);
        return rec;
    }
    async function getCredential(be, nowMs) { var c = await be.get('credentials', 'current'); return c && c.expiresAtMs > (nowMs == null ? Date.now() : nowMs) ? c : null; }

    /* ---------------------------------------------------------------- ballot */
    /** selections: {president:'<hash>', rep10:['<hash>','<hash>']}. resolveHash maps ids -> candidate hash when needed. */
    function buildEntries(selections, resolveHash) {
        var out = [];
        Object.keys(selections || {}).forEach(function (pos) {
            var code = POS_ORDER.indexOf(pos), m = /^rep(\d+)$/.exec(pos);
            if (code < 0 && m) { var g = parseInt(m[1], 10); if (g >= 7 && g <= 12) code = REP_BASE + g; }
            if (code < 0) return;
            var vals = Array.isArray(selections[pos]) ? selections[pos] : [selections[pos]];
            vals.forEach(function (v) {
                var s = String(v == null ? '' : v).trim();
                if (!/^[0-9a-f]{16,}$/i.test(s) && resolveHash) s = String(resolveHash(pos, s) || '');
                if (/^[0-9a-f]{16,}$/i.test(s)) out.push({ code: code, h8: s.toLowerCase().slice(0, 16) });
            });
        });
        if (out.length > 9) throw new Error('TOO_MANY_SELECTIONS');
        return out;
    }
    function entriesToPlain(entries) {
        var p = new Uint8Array(2 + entries.length * 9); p[0] = 1; p[1] = entries.length;
        entries.forEach(function (e, i) { p[2 + i * 9] = e.code; p.set(fromHex(e.h8), 3 + i * 9); });
        return p;
    }
    async function sealBallot(keys, plain) {
        var iv = rnd(12);
        var ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: iv }, keys.seal, plain));
        return { iv: b64u(iv), ct: b64u(ct) };
    }
    async function openBallot(keys, sealed) {
        return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: unb64u(sealed.iv) }, keys.seal, unb64u(sealed.ct)));
    }

    /* --------------------------------------------------------------- package */
    function compress(raw65) { var o = new Uint8Array(33); o[0] = 0x02 | (raw65[64] & 1); o.set(raw65.subarray(1, 33), 1); return o; }

    async function buildPackageBytes(o) {
        // o: {cred(parsed), encPubHex, plain(Uint8Array), txId(Uint8Array16), iat(sec), exp(sec), keys}
        var S = subtle();
        var serverPub = await S.importKey('raw', fromHex(o.encPubHex), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        var eph = await S.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        var ephRaw = new Uint8Array(await S.exportKey('raw', eph.publicKey));
        var shared = await S.deriveBits({ name: 'ECDH', public: serverPub }, eph.privateKey, 256);
        var hk = await S.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
        var salt = new Uint8Array(await S.digest('SHA-256', enc('EBOTO-QR-v3')));
        var info = concat(enc('aes-256-gcm|'), fromHex(o.cred.kid), o.txId);
        var aesBits = await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, hk, 256);
        var aesKey = await S.importKey('raw', aesBits, 'AES-GCM', false, ['encrypt']);
        var iv = rnd(12);
        var ctLen = o.plain.length + 16;
        var head = concat(new Uint8Array([0xEB, SCHEMA]), o.cred.bytes, o.txId, u32(o.iat), u32(o.exp), compress(ephRaw), iv, u16(ctLen));
        var ct = new Uint8Array(await S.encrypt({ name: 'AES-GCM', iv: iv, additionalData: head, tagLength: 128 }, aesKey, o.plain));
        var body = concat(head, ct);
        var sig = new Uint8Array(await S.sign({ name: 'ECDSA', hash: 'SHA-256' }, o.keys.sign.privateKey, body));
        return concat(body, sig);
    }

    /* --------------------------------------------------------- recovery store */
    function checksumInput(r) { return [r.txId, r.cid, r.kid, r.status, r.createdAtMs, r.ballot && r.ballot.iv, r.ballot && r.ballot.ct].join('|'); }
    async function checksum(r) { return toHex(new Uint8Array(await subtle().digest('SHA-256', enc(checksumInput(r))))); }

    function createRecovery(opts) {
        opts = opts || {};
        var be = opts.backend || (G.indexedDB ? createIdbBackend(opts.sessionId) : createMemoryBackend());
        var now = opts.now || function () { return Date.now(); };
        var cache = { keys: null };
        async function keys() { return cache.keys || (cache.keys = await ensureDeviceKeys(be)); }
        async function save(r) { r.updatedAtMs = now(); r.integrity = await checksum(r); await be.put('records', r.txId, r); return r; }

        async function verifyLocal(r) {
            if (!r || r.schema !== SCHEMA) return false;
            try { return (await checksum(r)) === r.integrity; } catch (e) { return false; }
        }
        async function pendingFor(cid) {
            var all = await be.all('records');
            var live = all.filter(function (r) { return r && r.cid === cid && (r.status === STATES.PENDING || r.status === STATES.QR_READY); });
            live.sort(function (a, b) { return b.createdAtMs - a.createdAtMs; });
            return live[0] || null;
        }

        var api = {
            backend: be, states: STATES,
            storageHealthy: function () { return probeStorage(be); },
            ensureKeys: keys,
            credential: function () { return getCredential(be, now()); },
            fetchCredential: function (o) { return fetchCredential(be, Object.assign({ now: now }, o)); },

            /**
             * Preserve the ballot (encrypted) as a PENDING recovery record. Reuses the existing pending record for this
             * credential (same txId) unless opts.replace === true (voter explicitly re-did the ballot).
             */
            preserve: async function (selections, o) {
                o = o || {};
                var cred = await getCredential(be, now());
                if (!cred) { var e = new Error('NO_CREDENTIAL'); e.code = 'NO_CREDENTIAL'; throw e; }
                if (!(await probeStorage(be))) { var e2 = new Error('STORAGE_UNAVAILABLE'); e2.code = 'STORAGE_UNAVAILABLE'; throw e2; }
                var existing = await pendingFor(cred.cid);
                if (existing && !o.replace && (await verifyLocal(existing))) return existing;
                if (existing) { existing.status = STATES.SUPERSEDED; await save(existing); }
                var entries = buildEntries(selections, o.resolveHash);
                if (!entries.length) { var e3 = new Error('EMPTY_BALLOT'); e3.code = 'EMPTY_BALLOT'; throw e3; }
                var k = await keys();
                var rec = { schema: SCHEMA, txId: toHex(rnd(16)), cid: cred.cid, kid: cred.kid, status: STATES.PENDING, createdAtMs: now(), ballot: await sealBallot(k, entriesToPlain(entries)), pkg: null, lastError: null, retryEligible: true, submitAttempts: 0 };
                return save(rec);
            },

            /** Build (or rebuild) the QR text for a record. Same txId, fresh iat/exp/ephemeral key. */
            generate: async function (txId) {
                var rec = await be.get('records', txId);
                if (!rec || !(await verifyLocal(rec))) { var e = new Error('RECORD_CORRUPT'); e.code = 'RECORD_CORRUPT'; throw e; }
                if (rec.status === STATES.SUBMITTED) { var e2 = new Error('ALREADY_SUBMITTED'); e2.code = 'ALREADY_SUBMITTED'; throw e2; }
                var cred = await getCredential(be, now());
                if (!cred || cred.cid !== rec.cid) { rec.status = STATES.EXPIRED; rec.retryEligible = false; await save(rec); var e3 = new Error('CREDENTIAL_EXPIRED'); e3.code = 'CREDENTIAL_EXPIRED'; throw e3; }
                var nowMs = now() + (cred.skewMs || 0); // align with server clock when known
                if (rec.pkg && rec.pkg.expMs > nowMs + 1000 && rec.pkg.text) return rec.pkg;   // still valid: show the same QR
                var iat = Math.floor(nowMs / 1000), exp = Math.min(iat + Math.floor(cred.packageTtlMs / 1000), Math.floor(cred.expiresAtMs / 1000));
                if (exp <= iat + 5) { rec.status = STATES.EXPIRED; await save(rec); var e4 = new Error('CREDENTIAL_EXPIRED'); e4.code = 'CREDENTIAL_EXPIRED'; throw e4; }
                var k = await keys(), plain = await openBallot(k, rec.ballot);
                var bytes = await buildPackageBytes({ cred: parseCredential(cred.credential), encPubHex: cred.encPub, plain: plain, txId: fromHex(rec.txId), iat: iat, exp: exp, keys: k });
                rec.pkg = { text: PREFIX + SCHEMA + '.' + b64u(bytes), iatMs: iat * 1000, expMs: exp * 1000, ref: rec.txId.slice(0, 8).toUpperCase(), schema: SCHEMA };
                rec.status = STATES.QR_READY;
                await save(rec);
                return rec.pkg;
            },

            /**
             * Recall a pending package after refresh / tab closure. Steps: locate -> integrity -> expiry -> server status -> restore.
             * Returns {found, state, record, pkg?, reason?}
             */
            recall: async function (o) {
                o = o || {};
                var cred = await getCredential(be, now());
                var all = await be.all('records');
                var rec = cred ? await pendingFor(cred.cid) : (all.filter(function (r) { return r && (r.status === STATES.PENDING || r.status === STATES.QR_READY); })[0] || null);
                if (!rec) return { found: false };
                if (!(await verifyLocal(rec))) return { found: true, state: 'CORRUPT', record: rec, reason: 'RECORD_CORRUPT' };
                if (!cred || cred.cid !== rec.cid) { rec.status = STATES.EXPIRED; rec.retryEligible = false; await save(rec); return { found: true, state: 'EXPIRED', record: rec, reason: 'CREDENTIAL_EXPIRED' }; }
                if (o.checkStatus) {
                    var st = null; try { st = await o.checkStatus(rec.txId); } catch (e) { st = null; }
                    if (st && st.status === 'CONFIRMED') { rec.status = STATES.SUBMITTED; rec.retryEligible = false; await save(rec); return { found: true, state: 'SUBMITTED', record: rec, receipt: st.receipt, hash: st.hash }; }
                    if (st && st.status === 'REJECTED') { rec.status = STATES.REJECTED; await save(rec); return { found: true, state: 'REJECTED', record: rec }; }
                }
                var pkg = null;
                try { pkg = await api.generate(rec.txId); } catch (e) { return { found: true, state: e.code === 'CREDENTIAL_EXPIRED' ? 'EXPIRED' : 'ERROR', record: rec, reason: e.code || e.message }; }
                return { found: true, state: 'AVAILABLE', record: await be.get('records', rec.txId), pkg: pkg };
            },

            markSubmitted: async function (txId) { var r = await be.get('records', txId); if (r) { r.status = STATES.SUBMITTED; r.retryEligible = false; r.pkg = null; await save(r); } },
            markRejected: async function (txId, code) { var r = await be.get('records', txId); if (r) { r.status = STATES.REJECTED; r.lastError = code || 'REJECTED'; r.retryEligible = false; await save(r); } },
            noteError: async function (txId, code) { var r = await be.get('records', txId); if (r) { r.lastError = code; r.submitAttempts = (r.submitAttempts || 0) + 1; await save(r); } },
            get: function (txId) { return be.get('records', txId); },
            list: function () { return be.all('records'); },
            clearAll: async function () { var all = await be.all('records'); for (var i = 0; i < all.length; i++) await be.del('records', all[i].txId); await be.del('credentials', 'current'); }
        };
        return api;
    }

    return {
        SCHEMA: SCHEMA, PREFIX: PREFIX, STATES: STATES, POS_ORDER: POS_ORDER,
        createRecovery: createRecovery, createMemoryBackend: createMemoryBackend, createIdbBackend: createIdbBackend,
        probeStorage: probeStorage, ensureDeviceKeys: ensureDeviceKeys, parseCredential: parseCredential,
        buildEntries: buildEntries, entriesToPlain: entriesToPlain, buildPackageBytes: buildPackageBytes,
        _util: { b64u: b64u, unb64u: unb64u, toHex: toHex, fromHex: fromHex }
    };
});
