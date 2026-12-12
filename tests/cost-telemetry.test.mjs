import test from 'node:test';
import assert from 'node:assert/strict';
import {withReadTelemetry, bindingCall, rtdbFetch} from '../src/lib/read-telemetry.js';

test('parallel requests isolate counters and track RTDB without consuming response', async t => {
  t.mock.method(globalThis,'fetch', async () => new Response('true',{headers:{'content-length':'4'}}));
  await Promise.all([1,3].map(count => withReadTelemetry(async meter => {
    const kv = {get() { assert.equal(this,kv); return 7; }};
    for (let i=0;i<count;i++) assert.equal(bindingCall(kv,'kv','get','private-key'),7);
    const response = await rtdbFetch('https://example.invalid',{method:'PUT',body:'é'});
    assert.equal(await response.json(),true);
    assert.deepEqual(meter.resources,{'kv.get':count, rtdbRequests:1,rtdbRequestBodyBytes:2,externalFetchAttempts:1,rtdbDeclaredResponseBytes:4});
  })));
});
