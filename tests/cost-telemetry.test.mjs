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
    assert.equal(meter.resources['kv.get'],count); assert.equal(meter.resources.rtdbRequestBodyBytes,2); assert.equal(meter.resources.rtdbDeclaredResponseBytes,4);
  })));
});

import {trackedFetch, readRtdbJson, measureBackground, trackedRead} from '../src/lib/read-telemetry.js';
import {telemetryRoute, telemetryRoutes} from '../src/lib/telemetry-routes.js';
import {readFileSync,readdirSync} from 'node:fs';
test('route registry covers every literal registration and hides dynamic identifiers',()=>{
 const actual=[];
 for(const f of readdirSync(new URL('../src/routes/',import.meta.url))) {
  for(const m of readFileSync(new URL('../src/routes/'+f,import.meta.url),'utf8').matchAll(/app\.(get|post|put|patch|delete|all)\(\s*["']([^"']+)["']/g)) actual.push(JSON.stringify([m[1].toUpperCase(),m[2]]));
 }
 assert.deepEqual(telemetryRoutes.map(x=>JSON.stringify(x)).sort(),actual.sort());
 for(const [method,path] of telemetryRoutes) assert.equal(telemetryRoute(method==='ALL'?'PATCH':method,path.replace(/:\w+/g,'private-id')),path);
 assert.equal(telemetryRoute('GET','/unknown/private-id'),'_unmatched');
 assert.equal(telemetryRoute('OPTIONS','/verify'),'/verify');
});
test('transport failures, HTTP failures and aggregation uncertainty are distinct',async t=>{
 let n=0;t.mock.method(globalThis,'fetch',async()=>{if(n++)throw Error('offline');return new Response('{}',{status:429});});
 await withReadTelemetry(async m=>{
  await trackedRead('count','https://firestore.googleapis.com/private?token=secret');
  await assert.rejects(trackedFetch('https://oauth2.googleapis.com/token'));
  assert.equal(m.resources['firestore.http.429'],1);assert.equal(m.resources['oauth.transportFailures'],1);
  assert.equal(m.resources.firestoreAggregationBillingUnknown,1);assert.equal(m.failedReadRequests,1);
  assert.ok(!JSON.stringify(m).includes('secret'));
 });
});
test('binding rejection and null cache miss are tracked without swallowing errors',async()=>{
 await withReadTelemetry(async m=>{
  await bindingCall({get:async()=>null},'kv','get','secret');
  await assert.rejects(bindingCall({put:async()=>{throw Error('quota');}},'kv','put','secret'));
  assert.equal(m.resources['kv.get.miss'],1);assert.equal(m.resources['kv.put.failure'],1);
 });
});
test('RTDB consumed bytes are UTF8 and not declared transfer bytes',async()=>{
 await withReadTelemetry(async m=>{assert.equal(await readRtdbJson(new Response('"é"')),'é');assert.equal(m.resources.rtdbConsumedBodyBytes,4);});
});
test('background events correlate with parent without double counting',async t=>{
 const logs=[];t.mock.method(console,'log',x=>logs.push(JSON.parse(x)));
 await withReadTelemetry(async m=>{await measureBackground('/vote',()=>bindingCall({get:()=>1},'kv','get','x'));assert.equal(logs[0].parentEventId,m.eventId);assert.equal(m.resources['kv.get'],undefined);assert.equal(logs[0].resources['kv.get'],1);});
});
