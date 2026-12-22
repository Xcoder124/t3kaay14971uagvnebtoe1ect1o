import assert from 'node:assert/strict';
import {env,reset,trace,request,fault,signed,q,sequence,transactions,adjustments,denied,out,counts} from './local.mjs';
import worker from '../src/index.js';
import {createFirestoreBillingStore} from '../src/lib/billing-firestore.js';
import {verifyEntitlementSignature,checkElectionEntitlementGate,finalizeVoterCapacityLifecycle} from '../src/lib/entitlement-guard.js';
import {pricingSnapshotCache} from '../src/routes/billing.js';
const store=createFirestoreBillingStore(env,{onMetric:()=>{throw Error('telemetry unavailable')}});
const results=[];
let offset=0;
const c='billing_sandbox_',get=(col,id)=>store.get(c+col,id);
const step=async (name,id)=>{
 const order=id&&await get('orders',id),ent=id&&await get('entitlements',id);
 results.push({name,payment:order?.P_o,access:ent?.A_o,review:order?.R_o,counts:counts(),adapter:store.metrics(),trace:trace.slice(offset)});
 offset=trace.length;out('finance',results);console.log(name);
};
const call=(p,b,u='qa',e=env)=>request(worker,p,b,u,{},e);
const quote='/quote?planId=2&country=PH',ck=id=>call('/checkout',{orderId:id});
function rejectOnce(test,stage='before'){
 fault[stage]=(k,b,path)=>{
  if(test(k,b,path)){delete fault[stage];throw Error('CONTROLLED_FAILURE')}
 };
}
const mutation=collection=>(k,b)=>k==='commit'&&b.writes.some(w=>w.update?.name.includes('/'+c+collection+'/'));
const orderBody=q=>({planId:2,organizationName:'Test College',quoteId:q.quoteId,idempotencyKey:crypto.randomUUID()});
async function create(){
 const r=await call('/orders',orderBody(await call(quote)));assert.equal(r.status,201);return r.order.id;
}
let seq=100;
const event=(tx,type='transaction.completed')=>({event_id:sequence('evt',++seq),event_type:type,occurred_at:new Date().toISOString(),data:type.startsWith('adjustment')?{transaction_id:tx.id}:{id:tx.id}});
const post=(ev,e=env,sig=signed(ev))=>request(worker,'/webhooks/paddle',ev,null,{'Paddle-Signature':sig},e);
async function consume(ev,retry=false,lostAck=false){
 let outcome;
 const body=q.find(m=>m.eventId===ev.event_id);assert.ok(body);
 await worker.queue({messages:[{body,ack(){outcome='ack'},retry(){outcome='retry'}}]},env,{});
 assert.equal(outcome,retry?'retry':'ack');
 const row=await get('webhook_inbox',ev.event_id);
 if(lostAck){assert.equal(row.status,'PROCESSED');return}
 assert.equal(row.status,retry?'PENDING':'PROCESSED');
 if(retry){assert.ok(row.attempts>0&&row.nextRetryAtMs);await store.set(c+'webhook_inbox',ev.event_id,{nextRetryAtMs:0},{merge:true})}
}
async function sweep(){
 const tasks=[];await worker.scheduled({scheduledTime:Date.UTC(2026,10,2,2,15)},env,{waitUntil:p=>tasks.push(p)});await Promise.all(tasks);
}
await reset();
assert.equal((await call(quote,undefined,null)).status,401);assert.equal((await call(quote,undefined,'unverified')).status,403);
const jp=await call('/quote?planId=2&country=JP');assert.equal(jp.status,200);assert.equal(jp.display.currency,'JPY');assert.ok(counts().ppp);
const ph=await call(quote);assert.equal(ph.display.amountMinor,49900);assert.equal(ph.payment.currency,'USD');
assert.equal((await call('/orders',orderBody(ph),'other')).status,409);
await store.set(c+'quotes',ph.quoteId,{expiresAt:'2020-01-01T00:00:00Z'},{merge:true});
assert.equal((await call('/orders',orderBody(ph))).status,409);
let previews=counts().preview;
await call(quote,undefined,'other',{...env,BILLING_POLICY_VERSION:'changed'});
assert.equal(counts().preview,previews+1);
pricingSnapshotCache.invalidate('sandbox');
fault.provider=k=>k==='preview'?Response.json({error:{}},{status:503}):undefined;
assert.equal((await call(quote)).status,502);delete fault.provider;
rejectOnce(mutation('quotes'));
assert.equal((await call(quote)).status,503);
rejectOnce(mutation('quotes'),'after');assert.equal((await call(quote)).status,503);
assert.ok((await store.queryIndexed(c+'quotes')).every(q=>!q.consumed));
await step('PAY-T01..03 F01/02 auth, FX/PPP, policy, preview failure, quote pre-submit and lost ACK');
const a=await create();
assert.equal((await call('/orders/'+a,undefined,'other')).status,404);
rejectOnce(mutation('orders'));assert.equal((await ck(a)).status,503);assert.equal(transactions.size,0);
const checks=await Promise.all([ck(a),ck(a)]);
assert.equal(transactions.size,1);assert.ok(checks.some(x=>x.status===200));
const tx=transactions.values().next().value;
assert.equal(tx.items.length,1);assert.equal(tx.items[0].quantity,1);
assert.equal((await ck(a)).transactionId,tx.id);
await step('PAY-T04/05 F03 checkout lock failure, concurrent creation and replay',a);
const b=await create();
fault.created=()=>{throw Error('accepted, network lost')};
assert.equal((await ck(b)).status,503);delete fault.created;
assert.equal((await ck(b)).status,409);
assert.equal((await get('orders',b)).R_o,'CHECKOUT_RECONCILIATION_REQUIRED');
const lost=[...transactions.values()].at(-1);
fault.provider=k=>k==='list'?Response.json({error:{}},{status:503}):undefined;
await sweep();assert.equal((await get('orders',b)).status,'checkout_pending');delete fault.provider;
await sweep();assert.equal((await get('orders',b)).transactionId,lost.id);
assert.equal((await ck(b)).transactionId,lost.id);assert.equal(transactions.size,2);
await step('PAY-T06 F04/14 provider loss, sweep failure then rediscovery',b);
tx.status='completed';
const ev=event(tx);
assert.equal((await post(ev,env,signed(ev,'wrong'))).status,401);
assert.equal((await post(ev,env,signed(ev,env.PADDLE_SANDBOX_WEBHOOK_SECRET,1000))).status,401);
rejectOnce(mutation('webhook_inbox'));assert.equal((await post(ev)).status,503);
assert.equal(await get('webhook_inbox',ev.event_id),null);
rejectOnce(mutation('webhook_inbox'),'after');
assert.equal((await post(ev)).duplicate,true);
assert.equal((await post(ev)).duplicate,true);
assert.equal(q.length,0);assert.equal((await get('webhook_inbox',ev.event_id)).status,'PENDING');
await sweep();assert.equal((await get('webhook_inbox',ev.event_id)).status,'PROCESSED');
await consume(ev);
const ent=await get('entitlements',a);
assert.equal(ent.A_o,'AVAILABLE');assert.equal(ent.maxRegisteredVoters,3500);
assert.ok((await verifyEntitlementSignature(ent,env.ENTITLEMENT_SIGNING_SECRET,{requireSignature:true})).ok);
assert.equal((await store.queryIndexed(c+'ledger')).length,1);
await step('PAY-T07/08/10 F05/06/18 inbox rejection, lost ACK, retry and signature under telemetry failure',a);
lost.status='completed';const ev2=event(lost);
assert.equal((await post(ev2,{...env,BILLING_QUEUE:{send:async()=>{throw Error('failed publish')}}})).status,200);
assert.equal((await get('webhook_inbox',ev2.event_id)).dispatchStatus,'DISPATCH_FAILED');
fault.provider=k=>k==='canonical'?Response.json({error:{}},{status:503}):undefined;await sweep();delete fault.provider;
assert.equal((await get('webhook_inbox',ev2.event_id)).status,'PENDING');
assert.equal(await get('entitlements',b),null);
await store.set(c+'webhook_inbox',ev2.event_id,{nextRetryAtMs:0},{merge:true});
rejectOnce(mutation('ledger'));await consume(ev2,true);assert.equal(await get('ledger','cap_'+lost.id),null);
rejectOnce(mutation('entitlements'));await consume(ev2,true);assert.equal(await get('entitlements',b),null);
assert.equal((await get('orders',b)).P_o,'UNPAID');
rejectOnce(mutation('entitlements'),'after');await consume(ev2,true,true);await consume(ev2);
assert.equal((await get('entitlements',b)).A_o,'AVAILABLE');
assert.equal((await store.queryIndexed(c+'ledger')).length,2);
await step('F07..12 publication, canonical, queue and atomic projection faults',b);
rejectOnce((k,_,p)=>k==='get'&&p.includes('_orders/'));
assert.equal((await call('/orders/'+b)).status,503);
assert.equal((await call('/orders/'+b)).entitlementActive,true);
assert.ok((await call('/orders')).orders.some(o=>o.id===b));
await step('PAY-T11 F13 failed status and server recovery',b);
const enforced={...env,BILLING_ENFORCEMENT_MODE:'enforce'};
const bind=electionId=>call('/entitlements/bind',{orderId:a,electionId},'qa',enforced);
assert.equal((await bind('demo1')).status,200);assert.equal((await bind('demo2')).status,409);
assert.equal((await call('/orders/'+a)).order.A_o,'BOUND');
const opts={electionId:'demo1',institutionId:'org-qa',additionalVoters:2,idempotencyKey:'op',action:'register_voter'};
const audit=await checkElectionEntitlementGate(env,store,opts);assert.equal(audit.mutated,false);
assert.equal(await get('capacity_reservations','demo1_op'),null);
assert.equal((await checkElectionEntitlementGate(enforced,store,opts)).allowed,true);
const finalize=()=>finalizeVoterCapacityLifecycle({store,collectionPrefix:'billing_sandbox',...opts,committedCount:2});
rejectOnce(mutation('capacity_reservations'),'after');await assert.rejects(finalize());await finalize();
assert.equal((await get('election_counts','demo1')).consumedCapacity,2);
assert.equal((await checkElectionEntitlementGate(enforced,store,{...opts,idempotencyKey:'excess',additionalVoters:3500})).allowed,false);
await step('F17 audit/enforce, lost capacity ACK and replay',a);
const r=await create(),ready=await ck(r),review=transactions.get(ready.transactionId);
review.status='completed';review.address.country_code='US';
const rec=await call('/reconcile',{orderId:r});
assert.equal(rec.order.P_o,'PAID');assert.equal(rec.order.A_o,'PAYMENT_REVIEW');assert.equal(rec.entitlementActive,false);
const e3=event(review);await post(e3);await consume(e3);assert.equal((await get('entitlements',r)).A_o,'PAYMENT_REVIEW');
await step('PAY-T12 captured country mismatch, signed review only',r);
async function adjust(t,action,amount,fail=false,status='approved'){
 const list=adjustments.get(t.id)||[];
 list.push({id:sequence('adj',seq+1),action,status,transaction_id:t.id,currency_code:t.currency_code,totals:{total:String(amount)},updated_at:new Date(Date.now()+seq*1000).toISOString()});
 adjustments.set(t.id,list);
 const eventRow=event(t,'adjustment.updated');await post(eventRow);
 if(fail){rejectOnce(mutation('ledger'));await consume(eventRow,true)}
 await consume(eventRow);
}
const gross=Number(tx.details.totals.total);
await adjust(tx,'refund',1,false,'rejected');assert.equal((await get('orders',a)).P_o,'PAID');
await adjust(tx,'refund',1,true);assert.equal((await get('orders',a)).P_o,'PARTIALLY_REFUNDED');
await adjust(tx,'refund',gross-1);assert.equal((await get('orders',a)).P_o,'REFUNDED');
adjustments.set(tx.id,[]);
const late=event(tx);await post(late);await consume(late);
assert.equal((await get('entitlements',a)).A_o,'REVOKED');
await step('PAY-T09/13 F15 refund, cumulative full refund, stale capture',a);
await adjust(lost,'chargeback',gross,true);assert.equal((await get('entitlements',b)).A_o,'REVOKED');
await adjust(lost,'refund',gross);await adjust(lost,'chargeback_reverse',gross);
assert.equal((await get('entitlements',b)).A_o,'REVOKED');
await step('PAY-T14 F16 chargeback reversal blocked by full refund',b);
assert.deepEqual(denied,[]);
const {runIncrementalReconciliation}=await import('../src/lib/billing-reconciliation.js');
const ledger='billing_sandbox_page';
for(let i=0;i<5;i++)await store.set(ledger+'_ledger','d'+i,{occurredAt:'2026-11-01T00:00:00Z',amountMinor:'7',direction:'credit',currency:'USD'});
const scan=()=>runIncrementalReconciliation({store,collectionPrefix:ledger,providerTotalsByCurrency:{USD:'35'},pageSize:2,maxPages:1});
const pages=[await scan(),await scan(),await scan()];
assert.deepEqual(pages.map(p=>p.entriesScanned),[2,2,1]);assert.equal(pages[2].balanced,true);
assert.equal((await runIncrementalReconciliation({store,collectionPrefix:ledger})).balanced,null);
await step('Ledger ties and carried subtotals, unavailable provider totals');
