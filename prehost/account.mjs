import assert from 'node:assert/strict';
import {reset,env,base,native,trace,fault,denied,out,project} from './local.mjs';
import {createFirestoreBillingStore} from '../src/lib/billing-firestore.js';
import {rtdbSet,rtdbGet,rtdbRemove} from '../src/lib/firebase.js';
import {createInstrumentedBillingStore} from '../src/lib/entitlement-guard.js';
const results={};
await reset();
const col='billing_sandbox_orders';
const store=createFirestoreBillingStore(env,{onMetric(){throw Error('sink offline')}});
const rival=createFirestoreBillingStore(env);
function check(id,fields){
 const m=store.metrics();for(const [key,value] of Object.entries(fields))assert.equal(m[key],value,id+' '+key);
 assert.equal(m.submittedMutations,m.confirmedMutations+m.rejectedMutations+m.ambiguousMutations);
 assert.ok(Object.values(m).every(Number.isFinite));
 results[id]=m;store.resetMetrics();
}
const options={merge:true},extra=Symbol();
const wrap=createInstrumentedBillingStore({set(...args){return args},runTransaction:async(fn,...args)=>fn({set(...a){return a}},...args)});
assert.deepEqual(await wrap.set(col,'k',{},options,extra),[col,'k',{},options,extra]);
assert.deepEqual(await wrap.runTransaction((tx,arg)=>tx.set(col,'k',{},options,arg),extra),[col,'k',{},options,extra]);
const trim=({_updateTime,_docId,...v})=>v;
async function sequence(s){
 const outputs=[];
 outputs.push(await s.set(col,'a',{x:1,y:3},{currentDocument:{exists:false}}));
 await assert.rejects(s.set(col,'a',{x:8},{currentDocument:{exists:false}}),e=>e.status==='ALREADY_EXISTS'||e.status==='FAILED_PRECONDITION');
 outputs.push(await s.set(col,'a',{x:2},options));
 outputs.push(trim(await s.get(col,'a')));
 assert.deepEqual(outputs.at(-1),{x:2,y:3});
 await s.set(col,'a',{z:3});assert.deepEqual(trim(await s.get(col,'a')),{z:3});
 outputs.push((await s.queryIndexed(col,{where:[['z','==',3]]})).map(trim));
 let attempts=0;
 outputs.push(await s.runTransaction(async tx=>{
  const doc=await tx.get(col,'a');
  if(++attempts===1)await rival.set(col,'a',{z:4});
  await tx.set(col,'a',{z:doc.z+1});
  return doc.z+1;
 }));
 assert.equal(attempts,2);assert.equal(outputs.at(-1),5);
 outputs.push(trim(await s.get(col,'a')));
 await s.delete(col,'a');assert.equal(await s.get(col,'a'),null);
 return outputs;
}
assert.deepEqual(await sequence(store),await sequence(createFirestoreBillingStore(env,{instrument:false})));
check('ACC-T01-T03-T06-T08-T11-T12',{txAttempts:2,txRetries:1,retryReadRequests:1,retryCommitRequests:1,retrySubmittedMutations:1,rejectedMutations:2,confirmedMutations:5,readRequests:6,queryRequests:1,queryDocuments:1});
trace.length=0;
await store.runTransaction(async tx=>{
 await tx.set(col,'k',{x:1});
 await tx.set(col,'k',{y:2},{merge:true});
 assert.deepEqual(await tx.get(col,'k'),{x:1,y:2});
});
assert.deepEqual(trace.map(e=>[e.kind,e.documents]),[['commit',1]]);
check('ACC-T04-T05-T07',{logicalReads:1,logicalWrites:2,pendingReads:1,readRequests:0,coalescedMutations:1,commitRequests:1,submittedMutations:1,confirmedMutations:1,committedWrites:1});
assert.deepEqual(trim(await rival.get(col,'k')),{x:1,y:2});
await assert.rejects(store.runTransaction(async tx=>{await tx.delete(col,'k');assert.equal(await tx.get(col,'k'),null);throw Error('abort')}),/abort/);
check('ACC-T09',{abandonedMutations:1,commitRequests:0,confirmedMutations:0,pendingReads:1});
fault.after=(kind,b,p,r)=>{if(kind==='commit'&&r.ok)throw Error('lost ack')};
await assert.rejects(store.runTransaction(async tx=>{await tx.set(col,'ack',{persisted:true})}),/lost ack/);
delete fault.after;assert.equal((await rival.get(col,'ack')).persisted,true);
check('ACC-T10',{ambiguousMutations:1,ambiguousCommits:1,committedWrites:0,abortedWrites:0,txRetries:0});
assert.equal((await native(base+'/'+col+'/k')).status,403);
assert.equal((await native(base+'/'+col+'/k',{method:'PATCH',body:'{"fields":{}}',headers:{'content-type':'application/json'}})).status,403);
const rtdb={...env,FIREBASE_DATABASE_URL:'http://127.0.0.1:19222'};
await rtdbSet(rtdb,'billing_sandbox_probe',{ok:true});assert.deepEqual(await rtdbGet(rtdb,'billing_sandbox_probe'),{ok:true});
await rtdbRemove(rtdb,'billing_sandbox_probe');
assert.equal(await rtdbGet(rtdb,'billing_sandbox_probe'),null);
const timings=[];
for(let i=0;i<6;i++)for(const enabled of i%2?[true,false]:[false,true]){
 const s=createFirestoreBillingStore(env,{instrument:enabled});
 const start=performance.now();for(let n=0;n<20;n++)await s.get(col,'k');
 timings.push({enabled,requests:20,ms:performance.now()-start});
}
assert.deepEqual(denied,[]);
out('account',{results,timings,anonymousReadWriteDenied:true,rtdbRoundtrip:true});
console.log('ACC-T01..12 • emulator rules and RTDB roundtrip OK');
