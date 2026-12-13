import test from 'node:test';
import assert from 'node:assert/strict';
import { withLoginCleanup } from '../src/lib/auth-cleanup.js';
const deferred = () => { let resolve, reject; const promise = new Promise((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject}; };
for (const status of [200,403,409,503]) test(`joins cleanup before returning ${status}`, async()=>{
 const gate=deferred(); let started=0, proceeded=false, finished=false;
 const result=withLoginCleanup(()=>{started++;return gate.promise},async()=>{proceeded=true;return {status}}).then(x=>{finished=true;return x});
 await new Promise(setImmediate); assert.equal(started,1); assert.equal(proceeded,true); assert.equal(finished,false);
 gate.resolve(); assert.deepEqual(await result,{status});
});
test('joins cleanup on continuation exception',async()=>{
 const gate=deferred(); const error=new Error('session write failed'); let finished=false;
 const result=withLoginCleanup(()=>gate.promise,async()=>{throw error});
 const checked=assert.rejects(result,e=>e===error).then(()=>{finished=true});
 await new Promise(setImmediate); assert.equal(finished,false); gate.resolve(); await checked;
});
test('unexpected cleanup rejection propagates',async()=>{
 await assert.rejects(withLoginCleanup(async()=>{throw Error('cleanup')},async()=>200),/cleanup/);
});
test('best effort KV failure remains nonfatal',async()=>{
 const cleanup=()=>Promise.reject(Error('KV unavailable')).catch(()=>{});
 assert.equal(await withLoginCleanup(cleanup,async()=>200),200);
});
test('route keeps cleanup after password rejection and before continuation',async()=>{
 const {readFile}=await import('node:fs/promises'); const s=await readFile(new URL('../src/routes/voters.js',import.meta.url),'utf8');
 assert.ok(s.indexOf('if (!ok)')<s.indexOf('return withLoginCleanup('));
 assert.ok(s.indexOf('return withLoginCleanup(')<s.indexOf('let loginVoter;'));
 assert.equal((s.match(/measure\("failed_login_clear"/g)||[]).length,2);
 assert.ok(s.indexOf('if (!ok)')<s.indexOf('const decision = await measure("failed_login_clear"'));
 assert.ok(s.indexOf('if (!decision.allowed)')<s.indexOf('return withLoginCleanup('));
});
