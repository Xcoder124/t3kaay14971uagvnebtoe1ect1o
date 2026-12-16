import { createHash } from 'node:crypto';

const hash = x =>
    createHash('sha256').update(x).digest('hex');

const counters = [
    'firestoreWrites',
    'externalFetchAttempts',
    'firestoreCommitAttempts',
    'firestoreCommitMutationAttempts',
    'firestoreAggregationBillingUnknown',
    'rtdbRequests',
    'rtdbTransactionAttempts',
    'rtdbConsumedBodyBytes',
    'rtdbDeclaredResponseBytes',
    'rtdbRequestBodyBytes',
    'cacheHits',
    'cacheLoads'
];

const routes = new Set([
    '/admin/cost/cb003/preview', '/admin/cost/cb003/batch', '/admin/cost/cb003/receipt',
    '/admin/voters', '/admin/voters/add', '/admin/voters/cache-refresh', '/admin/voters/readiness', '/api/admin/voters/validation',
    '/admin/verify', '/admin/verify-chain', '/admin/integrity-check', '/admin/retally/preview', '/vote/status',
    '/settings',
    '/dashboard',
    '/verify',
    '/vote',
    '/logout',
    '/candidates',
    '/vote/recovery',
    '/recovery/credential',
    '/assisted-device/status',
    '/api/firebase-config',
    '/api/system/quota-status',
    '/admin/login',
    '/admin/alerts',
    '/admin/alerts/status',
    '/admin/election/state',
    '/admin/manual-verifications',
    '/admin/status',
    '/api/admin/diagnostics',
    '/api/admin/firebase-usage',
    '/api/admin/system-health/readings',
    '_scheduled'
]);

const methods = new Set([
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS',
    'CRON',
    'BACKGROUND'
]);

const count = x =>
    Number.isSafeInteger(x) && x >= 0;

function number(x) {
    if (!count(x)) {
        throw Error('Invalid meter counter');
    }

    return x;
}

// --------------------------------------------------
// TELEMETRY SANITIZATION
// --------------------------------------------------

export function sanitize(s) {
    if (s?.event !== 'firestore_read_meter') {
        return null;
    }

    if (
        s.schemaVersion !== 2 ||
        typeof s.eventId !== 'string' ||
        !s.eventId ||
        !Number.isFinite(Date.parse(s.startedAt)) ||
        !Number.isInteger(s.status) ||
        s.status < 100 ||
        s.status > 599
    ) {
        throw Error('Invalid meter');
    }

    const o = {
        event: s.event,
        schemaVersion: 2,
        eventId: hash(s.eventId),
        startedAt: new Date(s.startedAt).toISOString(),

        method: methods.has(s.method)
            ? s.method
            : 'UNKNOWN',

        route: routes.has(s.route)
            ? s.route
            : '[unclassified]',

        status: s.status,
        durationMs: number(s.durationMs),
        estimatedReads: number(s.estimatedReads)
    };

    if (typeof s.parentEventId === 'string') {
        o.parentEventId = hash(s.parentEventId);
    }

    for (const k of [
        'readRequests',
        'failedReadRequests',
        'aggregationRequests'
    ]) {
        if (s[k] !== undefined) {
            o[k] = number(s[k]);
        }
    }

    o.resources = {};

    for (const k of counters) {
        if (
            s.resources?.[k] !== undefined ||
            s[k] !== undefined
        ) {
            o.resources[k] = number(
                s.resources?.[k] ?? s[k]
            );
        }
    }

    const resourceOperations = {
        kv: ['get', 'put', 'delete', 'list'],
        r2: ['get', 'put', 'delete', 'list', 'head']
    };

    for (const [b, ops] of Object.entries(
        resourceOperations
    )) {
        for (const k of ops) {
            if (s.resources?.[b]?.[k] !== undefined) {
                (o.resources[b] ??= {})[k] =
                    number(s.resources[b][k]);
            }
        }
    }

    return o;
}

// --------------------------------------------------
// SAFE API DIAGNOSTICS
// --------------------------------------------------

function valueType(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';

    return typeof value;
}

function knownKeys(value, allowed) {
    if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value)
    ) {
        return [];
    }

    return allowed.filter(key =>
        Object.hasOwn(value, key)
    );
}

function logResponseStructure(j, result, events, limit) {
    const knownStatuses = [
        'COMPLETED',
        'RUNNING',
        'FAILED',
        'PENDING',
        'SUCCESS',
        'ERROR',
        'completed',
        'running',
        'failed',
        'pending',
        'success',
        'error'
    ];

    console.log(
        'AUTO-06 API structure:',

        JSON.stringify({
            responseType: valueType(j),

            success: j?.success === true,

            responseKeys: knownKeys(j, [
                'success',
                'result',
                'errors',
                'messages',
                'result_info'
            ]),

            resultType: valueType(result),

            resultKeys: knownKeys(result, [
                'status',
                'events',
                'data',
                'results',
                'series',
                'statistics',
                'queryId',
                'runId',
                'cursor',
                'offset',
                'pagination'
            ]),

            status: knownStatuses.includes(result?.status)
                ? result.status
                : valueType(result?.status),

            eventsContainerType:
                valueType(result?.events),

            eventsContainerKeys: knownKeys(
                result?.events,
                [
                    'events',
                    'data',
                    'results',
                    'items',
                    'count',
                    'total',
                    'cursor',
                    'offset',
                    'next',
                    'hasMore'
                ]
            ),

            eventsIsArray: Array.isArray(events),

            eventCount: Array.isArray(events)
                ? events.length
                : null,

            // CORRECTION C:
            // Report the API-provided event count.
            // Diagnostic only; not used for pagination
            // or independent coverage verification.

            totalMatchingEvents:
                Number.isSafeInteger(result?.events?.count)
                    ? result.events.count
                    : null,

            directEventCount: Array.isArray(result?.events)
                ? result.events.length
                : null,

            errorCount: Array.isArray(j?.errors)
                ? j.errors.length
                : null,

            errorCodes: Array.isArray(j?.errors)
                ? j.errors
                    .map(e => e?.code)
                    .filter(Number.isSafeInteger)
                    .slice(0, 10)
                : [],

            requestedLimit: limit

        }, null, 2)
    );
}

// --------------------------------------------------
// CLOUDFLARE TELEMETRY ACQUISITION
// --------------------------------------------------

export async function acquire({
    account,
    token,
    worker,
    start,
    end,
    limit = 500,
    maxPages = 20,
    now = Date.now(),
    fetcher = fetch
}) {
    console.log('AUTO-06 acquisition diagnostic v3');

    const from = Date.parse(start);
    const to = Date.parse(end);

    // Validate configuration before making API requests.

    if (
        !/^[a-f0-9]{32}$/i.test(account) ||
        !token ||
        !/^[a-z0-9_-]{1,100}$/i.test(worker) ||
        !Number.isFinite(from) ||
        !Number.isFinite(to) ||
        from >= to ||
        to > now ||
        from < now - 7 * 86400000 ||
        to - from > 3600000 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 2000 ||
        !Number.isInteger(maxPages) ||
        maxPages < 1 ||
        maxPages > 20
    ) {
        throw Error('Invalid acquisition configuration');
    }

    console.log(
        'AUTO-06 configuration validated:',

        JSON.stringify({
            durationMinutes: (to - from) / 60000,
            limit,
            maxPages
        })
    );

    let offset;
    let pages = 0;
    let scanned = 0;
    let complete = false;

    const rows = [];
    const seen = new Set();

    while (pages < maxPages) {
        console.log(
            `AUTO-06 requesting page ${pages + 1}`
        );

        const body = {
            queryId: 'eboto-auto06',
            dry: true,
            view: 'events',

            timeframe: {
                from,
                to
            },

            limit,

            parameters: {

                // CORRECTION A:
                // Updated dataset identifier.

                datasets: ['cloudflare-workers'],

                filters: [
                    {
                        key: '$metadata.service',
                        operation: 'eq',
                        type: 'string',
                        value: worker
                    }
                ]
            },

            ...(offset
                ? {
                    offset,
                    offsetDirection: 'next'
                }
                : {})
        };

        let res;

        try {
            res = await fetcher(
                `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`,
                {
                    method: 'POST',

                    headers: {
                        Authorization: `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    },

                    body: JSON.stringify(body),

                    redirect: 'error',

                    signal: AbortSignal.timeout(20000)
                }
            );

        } catch {
            throw Error('Cloudflare transport failed');
        }

        console.log(
            `AUTO-06 HTTP status: ${res.status}`
        );

        if (!res.ok) {
            throw Error(`Cloudflare HTTP ${res.status}`);
        }

        if (!res.body) {
            throw Error('Missing API response body');
        }

        // Enforce response-size limit.

        const reader = res.body.getReader();

        let size = 0;
        const chunks = [];

        try {
            while (true) {
                const { done, value } =
                    await reader.read();

                if (done) break;

                size += value.length;

                if (size > 10 * 1024 * 1024) {
                    try {
                        await reader.cancel();
                    } catch {
                        // Preserve the original size-limit error.
                    }

                    throw Error('Response too large');
                }

                chunks.push(value);
            }

        } finally {
            reader.releaseLock();
        }

        let j;

        try {
            j = JSON.parse(
                Buffer.concat(chunks).toString()
            );

        } catch {
            throw Error('Invalid API JSON');
        }

        const result = j?.result;
        const events = result?.events?.events;

        // Diagnostics must run before response validation.

        logResponseStructure(
            j,
            result,
            events,
            limit
        );

        // Validate each response condition independently.

        if (j?.success !== true) {
            throw Error('Cloudflare API reported failure');
        }

        if (
            !result ||
            typeof result !== 'object' ||
            Array.isArray(result)
        ) {
            throw Error('Missing API result');
        }

        // CORRECTION B:
        // The observed live API response does not
        // necessarily contain a status property.
        // Reject unexpected statuses only when present.

        if (
            result.status !== undefined &&
            result.status !== 'COMPLETED'
        ) {
            throw Error('Unexpected API query status');
        }

        if (!Array.isArray(events)) {
            throw Error('Unexpected API events structure');
        }

        if (events.length > limit) {
            throw Error('API event limit exceeded');
        }

        pages++;

        console.log(
            `AUTO-06 page ${pages}: ${events.length} events`
        );

        // Validate scope and sanitize telemetry.

        for (const e of events) {
            if (
                e?.$metadata?.service !== worker ||
                e?.$workers?.truncated === true ||
                !Number.isFinite(e?.timestamp) ||
                e.timestamp < from ||
                e.timestamp > to
            ) {
                throw Error('Unexpected event scope');
            }

            const id = e.$metadata?.id;

            if (
                typeof id !== 'string' ||
                !id ||
                seen.has(id)
            ) {
                throw Error('Repeated or missing cursor');
            }

            seen.add(id);
            scanned++;

            const s = sanitize(e.source);
            if (s && typeof e.$workers?.scriptVersion?.id === "string") s.versionHash = hash(e.$workers.scriptVersion.id);

            if (s) {
                rows.push(s);
            }

            if (rows.length > 10000) {
                throw Error('Meter limit exceeded');
            }
        }

        // A short page is treated as the end of pagination
        // under the current API response assumptions.

        if (events.length < limit) {
            complete = true;
            break;
        }

        const nextOffset =
            events.at(-1)?.$metadata?.id;

        if (
            typeof nextOffset !== 'string' ||
            !nextOffset ||
            nextOffset === offset
        ) {
            throw Error('Repeated or missing cursor');
        }

        offset = nextOffset;
    }

    if (!complete) {
        throw Error('Page budget exhausted');
    }

    if (!rows.length) {
        throw Error('No structured meters found');
    }

    console.log(
        'AUTO-06 acquisition completed:',

        JSON.stringify({
            pages,
            scanned,
            meters: rows.length
        })
    );

    return {
        rows,

        evidence: {
            pages,
            scanned,
            meters: rows.length,

            requestedWindow: {
                start,
                end
            },

            coverageVerified: false,
            benchmarkAccepted: false
        }
    };
}
