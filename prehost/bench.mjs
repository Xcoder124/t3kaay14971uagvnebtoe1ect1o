import {Hono} from 'hono';
import assert from 'node:assert/strict';
import {env,request,reset,counts,fault,trace,transactions,sequence,signed,q,out,denied} from './local.mjs';
import {registerBillingRoutes,pricingSnapshotCache as cache} from '../src/routes/billing.js';
import worker from '../src/index.js';
import {createFirestoreBillingStore} from '../src/lib/billing-firestore.js';
import {reconcileCapacityReservations} from '../src/lib/entitlement-guard.js';
import {buildSetWrite,firestoreCommit,clearFirebaseAuthCaches} from '../src/lib/firebase.js';
import {createHash} from 'node:crypto';
const prefix='billing_sandbox',store=createFirestoreBillingStore(env);
function routes(cachePricing){const app=new Hono();registerBillingRoutes(app,{cachePricing});return app}
function resources(){
 const n=counts(),commits=trace.filter(r=>r.kind==='commit');
 return {...n,submitted:commits.reduce((a,c)=>a+c.documents,0),confirmed:commits.filter(c=>c.status===200).reduce((a,c)=>a+c.documents,0),
   queryRows:trace.reduce((a,t)=>a+(t.rows||0),0),queue:q.length};
}
function checksum(obj){return createHash('sha256').update(JSON.stringify(obj)).digest('hex')}
const price='/quote?planId=2&country=PH';
async function pricing(enabled){
 const api=routes(enabled);
 await reset();clearFirebaseAuthCaches();cache.invalidate('sandbox');
 const start=cache.stats(),now=Date.now;
 const issue=i=>request(api,price,undefined,'quote'+i);
 let release;
 const hold=new Promise(resolve=>{release=resolve});
 fault.provider=async k=>{if(k==='preview')await hold};
 const burst=Array.from({length:10},(_,i)=>issue(i));
 for(let n=0;n<500&&((enabled?cache.stats().misses-start.misses:counts().preview||0)<10||!counts().preview);n++)await new Promise(r=>setTimeout(r,5));
 const pending={misses:cache.stats().misses-start.misses,previews:counts().preview};
 release();delete fault.provider;
 assert.equal(pending.previews,enabled?1:10);
 if(enabled)assert.equal(pending.misses,10);
 const all=await Promise.all(burst);
 for(let i=10;i<30;i++)all.push(await issue(i));
 const preExpiry=counts().preview;
 Date.now=()=>now()+301000;
 try{all.push(await issue(30))}finally{Date.now=now}
 assert.equal(new Set(all.map(r=>r.quoteId)).size,31);
 const measured=resources(),requests=trace.slice();
 const terms=[];
 for(const [i,r] of all.entries()){
  assert.equal(r.status,200);
  const snapshot=await store.get(prefix+'_quotes',r.quoteId);
  assert.equal(snapshot.uid,'quote'+i);assert.equal(snapshot.consumed,false);
  terms.push([snapshot.uid,r.plan.id,r.payment.currency,r.payment.amountMinor,r.display.amountMinor,r.preview.totalMinor,snapshot.consumed]);
 }
 assert.equal(measured.preview,enabled?2:31);assert.equal(measured.confirmed,31);
 const stats=cache.stats();
 return {pending,preExpiry,measured,requests,digest:checksum(terms),hits:stats.hits-start.hits,misses:stats.misses-start.misses};
}
// Both arms start with the same warm FX cache and a cold price cache.
assert.equal((await request(routes(false),price,undefined,'warm')).status,200);
const pricingRuns=[await pricing(false),await pricing(true)];
assert.equal(pricingRuns[0].digest,pricingRuns[1].digest);
out('pricing',pricingRuns);
const clock=1766600000000;
async function reconcile(enabled){
 await reset();
 const col=prefix+'_capacity_reservations',cc=prefix+'_election_counts';
 const seed=Array.from({length:98},(_,i)=>{
  const when=clock+(i<96?60000:-1000),k=String(i).padStart(2,'0');
  return {reservationId:'el_'+k,idempotencyKey:k,electionId:'el',requestedCount:i===97?2:1,
   ...(i%2?{state:'RECONCILIATION_REQUIRED',nextRetryAtMs:when}:{state:'RESERVED',expiresAtMs:when})};
 });
 const counter={electionId:'el',entitlementId:'ent',reservedCapacity:99,consumedCapacity:0,registeredCount:0};
 await firestoreCommit(env,[...seed.map(d=>buildSetWrite(env,col+'/'+d.reservationId,d)),buildSetWrite(env,cc+'/el',counter)]);
 const state=async()=>{
  const rows=await store.queryIndexed(col,{limit:100});
  const records=rows.concat(await store.get(cc,'el')).map(({_updateTime,...x})=>Object.entries(x).sort(([a],[b])=>a.localeCompare(b)));
  return checksum(records.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
 };
 const before=await state();store.resetMetrics();trace.length=0;
 const eligible=[];
 // B1 removes range pushdown only. Each state fits in one 50-document page.
 const adapter=enabled?store:{...store,queryIndexed:(c,o)=>store.queryIndexed(c,{where:o.where.filter(w=>w[1]==='=='),limit:50})};
 const t=performance.now();
 const sweep=await reconcileCapacityReservations({store:adapter,collectionPrefix:prefix,workerId:'same',maxItems:100,nowMs:clock,
 resolveMutationEvidence:async r=>{eligible.push(r.reservationId);return {status:'COMMITTED',committedCount:r.requestedCount,releasedCount:0}}});
 const result={before,sweep,eligible:eligible.sort(),backlog:[2,2-sweep.committed],ms:performance.now()-t,meter:store.metrics(),wire:resources(),requests:trace.slice()};
 assert.equal(sweep.errors,0);assert.equal(sweep.committed,2);assert.deepEqual(eligible,['el_96','el_97']);
 assert.equal(result.meter.queryDocuments,enabled?2:98);
 assert.equal((await store.get(cc,'el')).consumedCapacity,3);
 result.after=await state();return result;
}
const reconciliation=[await reconcile(false),await reconcile(true)];
for(const field of ['before','after','eligible','sweep'])assert.deepEqual(reconciliation[0][field],reconciliation[1][field]);
out('reconciliation',reconciliation);
console.log('EMP-T03..05',pricingRuns.map(r=>r.measured),reconciliation.map(r=>r.wire));
const runs=[];
async function cohort(size,enabled){
 await reset();clearFirebaseAuthCaches();cache.invalidate('sandbox');
 const api=routes(enabled),t=performance.now(),cpu=process.cpuUsage();
 const refs=[];
 async function buy(i){
  const uid='purchase'+size+'-'+i;
  const call=(path,b)=>request(api,path,b,uid);
  const quote=await call(price);assert.equal(quote.status,200);
  const input={planId:2,organizationName:'Fixture',quoteId:quote.quoteId,idempotencyKey:'00000000-0000-4000-8000-'+String(i).padStart(12,'0')};
  const order=await call('/orders',input);assert.equal(order.status,201);
  const id=order.order.id,ck=await call('/checkout',{orderId:id});assert.equal(ck.status,200);
  if(i%10===0)assert.equal((await call('/checkout',{orderId:id})).transactionId,ck.transactionId);
  const tx=transactions.get(ck.transactionId);tx.status='completed';
  const ev={event_id:sequence('evt',i+1),event_type:'transaction.completed',data:{id:tx.id}};
  const hook=()=>request(api,'/webhooks/paddle',ev,null,{'paddle-signature':signed(ev)});
  assert.equal((await hook()).status,200);
  if(i%10===0)assert.equal((await hook()).duplicate,true);
  refs.push({id,uid,tx:tx.id,ev:ev.event_id,quoteId:quote.quoteId});
 }
 for(let i=0;i<size;i+=10){
  await Promise.all(Array.from({length:Math.min(10,size-i)},(_,j)=>buy(i+j)));
  let ack=0;
  await worker.queue({messages:q.slice(i).map(body=>({body,ack(){ack++},retry(){throw Error('retry')}}))},env,{});
  assert.equal(ack,q.length-i);
 }
 const decisions=[];
 for(const {id,uid} of refs){
  const r=await request(api,'/orders/'+id,undefined,uid);
  assert.equal(r.entitlementActive,true);assert.equal(r.order.P_o,'PAID');
  decisions.push([r.order.P_o,r.order.A_o,r.order.plan.maxVoters,r.order.payment.amountMinor,r.entitlementActive]);
 }
 const usage=process.cpuUsage(cpu);
 const run={size,enabled,initial:{orders:0,ledger:0,entitlements:0},ms:performance.now()-t,nodeCpuMs:(usage.user+usage.system)/1000,resources:resources(),requests:trace.slice(),state:checksum(decisions)};
 assert.equal(q.length,size);assert.equal(transactions.size,size);
 for(const {id,uid,tx,ev,quoteId} of refs){
  const [e,l,w,v]=await Promise.all([['entitlements',id],['ledger','cap_'+tx],['webhook_inbox',ev],['quotes',quoteId]].map(([c,k])=>store.get(prefix+'_'+c,k)));
  assert.equal(e.uid,uid);assert.equal(e.maxRegisteredVoters,3500);assert.ok(e.signature);assert.equal(l.orderId,id);
  assert.equal(w.status,'PROCESSED');assert.equal(v.consumed,true);
 }
 return run;
}
for(const size of [0,1,10,50,100,500]){
 const a=await cohort(size,false),b=await cohort(size,true);
 assert.equal(a.state,b.state);assert.equal(a.resources.confirmed,b.resources.confirmed);
 for(const k of ['auth','get','commit','create','canonical','adjustments','queue','submitted'])assert.equal(a.resources[k],b.resources[k],k);
 runs.push(a,b);out('cohorts',runs);
 console.log('EMP-T07',size,a.resources.preview,b.resources.preview);
}
assert.deepEqual(denied,[]);
