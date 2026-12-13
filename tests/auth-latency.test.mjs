import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withAuthLatency,createAuthLatency} from '../src/lib/auth-latency.js';
const ctx = {env:{AUTH_LATENCY_ENABLED:'true'}};
test('success and early rejection preserve response identity and emit only timing metadata', async()=>{
 for(const status of [200,400,401,403,409,429,503]) {
  let now=0; const logs=[]; const response={status,secret:'private'};
  const run=withAuthLatency(async(c,measure)=>{assert.equal(await measure('captcha',()=>{now+=12;return 'secret-token'}),'secret-token');return response},{clock:()=>now,emit:s=>logs.push(s)});
  assert.equal(await run(ctx),response); assert.equal(logs.length,1); const log=JSON.parse(logs[0]); assert.equal(log.status,status); assert.equal(log.total_ms,12); assert.equal(log.stages[0].duration_ms,12); assert.ok(!logs[0].includes('secret')); assert.ok(!logs[0].includes('private'));
 }
});
test('disabled by default, no clock or log access',async()=>{
 const run=withAuthLatency(async(c,measure)=>({status:200,value:await measure('captcha',()=>42)}),{clock:()=>{throw Error('clock')},emit:()=>assert.fail()}); assert.deepEqual(await run({env:{}}),{status:200,value:42});
});
test('parallel timing offsets overlap and are not summed',async()=>{
 let now=0;const logs=[];const m=createAuthLatency({enabled:true,clock:()=>now,emit:s=>logs.push(JSON.parse(s))});let release;const pending=new Promise(r=>release=r);const a=m.measure('voter_lookup',()=>pending);now=2;await m.measure('assisted_device',()=>{now=5});now=10;release();await a;m.finish(200);m.finish(200);assert.equal(logs.length,1);assert.equal(logs[0].total_ms,10);assert.deepEqual(logs[0].stages.map(s=>[s.offset_ms,s.duration_ms]),[[0,10],[2,3]]);
});
test('thrown error preserved, message never logged, status unknown',async()=>{
 const logs=[];const err=Error('private credential');const run=withAuthLatency(async(c,m)=>m('voter_lookup',()=>{throw err}),{emit:s=>logs.push(s)});await assert.rejects(run(ctx),e=>e===err);const log=JSON.parse(logs[0]);assert.equal(log.status,null);assert.equal(log.outcome,'threw');assert.equal(log.stages[0].outcome,'rejected');assert.ok(!logs[0].includes('private'));
});
test('caught operation failure and logging failure preserve response',async()=>{
 const logs=[];const run=withAuthLatency(async(c,m)=>{await m('session_read',()=>Promise.reject(Error('private'))).catch(()=>null);return {status:200}},{emit:s=>{logs.push(JSON.parse(s));throw Error('sink')}});assert.equal((await run(ctx)).status,200);assert.equal(logs[0].stages[0].outcome,'rejected');
});
test('concurrent requests have independent meters',async()=>{
 const logs=[];const run=withAuthLatency(async(c,m)=>{await m(c.stage,()=>Promise.resolve());return {status:c.status}},{emit:s=>logs.push(JSON.parse(s))});await Promise.all([run({...ctx,stage:'captcha',status:403}),run({...ctx,stage:'session_write',status:200})]);assert.equal(logs.length,2);for(const log of logs)assert.deepEqual(log.stages.map(s=>s.stage),[log.status===403?'captcha':'session_write']);
});
test('unknown stage labels are not emitted',async()=>{const logs=[];const m=createAuthLatency({enabled:true,emit:s=>logs.push(JSON.parse(s))});assert.equal(await m.measure('private identifier',()=>7),7);m.finish(200);assert.deepEqual(logs[0].stages,[]);});
