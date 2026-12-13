import test from 'node:test';
import assert from 'node:assert/strict';

import {
    acquire,
    sanitize
} from '../scripts/cost-analysis/cloudflare.mjs';

import {
    analyzeTelemetry
} from '../scripts/cost-analysis/analyzer.mjs';

// --------------------------------------------------
// TEST CONFIGURATION
// --------------------------------------------------

const now = Date.parse('2026-12-13T05:00:00Z');
const start = '2026-12-13T04:00:00Z';
const end = '2026-12-13T05:00:00Z';

const meter = {
    event: 'firestore_read_meter',
    schemaVersion: 2,
    eventId: 'secret-id',
    startedAt: start,
    method: 'GET',
    route: '/settings',
    status: 200,
    durationMs: 10,
    estimatedReads: 3,
    secret: 'private'
};

const event = (id = 'a', source = meter) => ({
    $metadata: {
        id,
        service: 'worker'
    },
    timestamp: now - 1000,
    source
});

const response = events =>
    new Response(
        JSON.stringify({
            success: true,
            result: {
                status: 'COMPLETED',
                events: {
                    events
                }
            }
        })
    );

const config = {
    account: 'a'.repeat(32),
    token: 'secret-token',
    worker: 'worker',
    start,
    end,
    now
};

// --------------------------------------------------
// 01 — SANITIZATION AND ANALYZER COMPATIBILITY
// --------------------------------------------------

test('sanitization and analyzer compatibility', () => {
    const s = sanitize(meter);

    assert(!JSON.stringify(s).includes('secret'));

    assert.equal(
        analyzeTelemetry([s]).summary.totals.estimatedReads,
        3
    );
});

// --------------------------------------------------
// 02 — PAGINATION AND SCOPED REQUEST
// --------------------------------------------------

test('pagination and scoped request', async () => {
    let calls = 0;

    const r = await acquire({
        ...config,
        limit: 1,

        fetcher: async (url, opt) => {
            const b = JSON.parse(opt.body);

            assert.equal(
                b.parameters.filters[0].value,
                'worker'
            );

            assert.equal(b.view, 'events');
            assert.equal(opt.redirect, 'error');

            if (calls++) {
                assert.equal(b.offset, 'a');

                return response([]);
            }

            return response([event()]);
        }
    });

    assert.equal(r.evidence.pages, 2);
    assert.equal(r.evidence.benchmarkAccepted, false);
});

// --------------------------------------------------
// 03–06 — HTTP FAILURE HANDLING
// --------------------------------------------------

for (const status of [401, 403, 429, 500]) {
    test(`HTTP ${status} fails closed`, async () => {
        await assert.rejects(
            acquire({
                ...config,

                fetcher: async () =>
                    new Response('private', {
                        status
                    })
            }),

            new RegExp(`HTTP ${status}`)
        );
    });
}

// --------------------------------------------------
// 07 — PAGE LIMIT ENFORCEMENT
// --------------------------------------------------

test('page cap', async () => {
    await assert.rejects(
        acquire({
            ...config,
            limit: 1,
            maxPages: 1,

            fetcher: async () =>
                response([event()])
        }),

        /budget/
    );
});

// --------------------------------------------------
// 08 — REPEATED CURSOR DETECTION
// --------------------------------------------------

test('repeated cursor', async () => {
    await assert.rejects(
        acquire({
            ...config,
            limit: 1,

            fetcher: async () =>
                response([event()])
        }),

        /cursor/
    );
});

// --------------------------------------------------
// 09 — EMPTY TELEMETRY REJECTION
// --------------------------------------------------

test('empty meters', async () => {
    await assert.rejects(
        acquire({
            ...config,

            fetcher: async () =>
                response([])
        }),

        /No structured/
    );
});

// --------------------------------------------------
// 10 — INCORRECT WORKER REJECTION
// --------------------------------------------------

test('wrong service', async () => {
    await assert.rejects(
        acquire({
            ...config,

            fetcher: async () =>
                response([
                    {
                        ...event(),

                        $metadata: {
                            id: 'a',
                            service: 'other'
                        }
                    }
                ])
        }),

        /scope/
    );
});

// --------------------------------------------------
// 11 — INVALID COUNTER REJECTION
// --------------------------------------------------

test('invalid counter', () => {
    assert.throws(() =>
        sanitize({
            ...meter,
            estimatedReads: -1
        })
    );
});

// --------------------------------------------------
// 12 — INVALID ACQUISITION WINDOW
// --------------------------------------------------

test('invalid window', async () => {
    await assert.rejects(
        acquire({
            ...config,
            start: end
        }),

        /configuration/
    );
});

// --------------------------------------------------
// 13 — INVALID API RESPONSE (CORRECTED)
// --------------------------------------------------

test('invalid response', async () => {
    await assert.rejects(
        acquire({
            ...config,

            fetcher: async () =>
                new Response('{}')
        }),

        {
            message: 'Cloudflare API reported failure'
        }
    );
});

// --------------------------------------------------
// 14 — BACKGROUND EVENT PSEUDONYMIZATION
// --------------------------------------------------

test('background parent pseudonym matches', () => {
    assert.equal(
        sanitize({
            ...meter,
            parentEventId: meter.eventId
        }).parentEventId,

        sanitize(meter).eventId
    );
});
