import {convertV4MiniflareOptions,Miniflare,Response as MFResponse} from 'miniflare';
import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {env,reset,transactions,transport,sequence,signed,token,out,trace,denied,counts} from './local.mjs';
import {createFirestoreBillingStore} from '../src/lib/billing-firestore.js';
await reset();
const store=createFirestoreBillingStore(env);
const {outputFiles}=await build({entryPoints:['src/index.js'],bundle:true,format:'esm',platform:'browser',external:['node:*'],write:false});
const {EBOTO_CACHE,BILLING_QUEUE,...bindings}=env;
const mf=new Miniflare(convertV4MiniflareOptions({cf:false,modules:true,script:outputFiles[0].text,compatibilityDate:'2026-12-01',compatibilityFlags:['nodejs_compat'],bindings,
 kvNamespaces:['EBOTO_CACHE'],durableObjects:{AUTH_STATE:{className:'AuthState',useSQLite:true}},
 queueProducers:{BILLING_QUEUE:'eboto-billing-inbox-sandbox'},queueConsumers:{'eboto-billing-inbox-sandbox':{maxBatchTimeout:1}},
 outboundService:async req=>{
  const res=await transport(req.url,{method:req.method,headers:Object.fromEntries(req.headers),body:req.body?await req.text():undefined});
  return new MFResponse(await res.arrayBuffer(),{status:res.status,headers:{'content-type':'application/json'}});
 }}));
try{
 const kv=await mf.getKVNamespace('EBOTO_CACHE');
 await kv.put('google_oauth:sandbox:'+env.FIREBASE_PROJECT_ID+':'+env.FIREBASE_CLIENT_EMAIL+':default','owner');
 const url='https://local.invalid/api/billing/';
 const call=(p,opts)=>mf.dispatchFetch(url+p,opts);
 assert.equal((await call('config')).status,401);
 const headers={authorization:'Bearer '+token('worker')};
 let quote;
 for(let n=0;n<2;n++){
  const response=await call('quote?planId=2&country=PH',{headers});
  assert.equal(response.status,200);quote=await response.json();
 }
 assert.equal(counts().preview,1);
 const post=async(path,body)=>{
  const r=await call(path,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.ok(r.ok,path+' '+r.status);return r.json();
 };
 const order=await post('orders',{quoteId:quote.quoteId,planId:2,idempotencyKey:crypto.randomUUID(),organizationName:'Worker Fixture'});
 const checkout=await post('checkout',{orderId:order.order.id});
 transactions.get(checkout.transactionId).status='completed';
 const good={event_id:sequence('evt',799),event_type:'transaction.completed',data:{id:checkout.transactionId}};
 const accepted=await call('webhooks/paddle',{method:'POST',headers:{'paddle-signature':signed(good)},body:JSON.stringify(good)});
 assert.equal(accepted.status,200);
 for(let i=0;i<100;i++){
  if((await store.get('billing_sandbox_webhook_inbox',good.event_id))?.status==='PROCESSED')break;
  await new Promise(r=>setTimeout(r,100));
 }
 const ent=await store.get('billing_sandbox_entitlements',order.order.id);
 assert.equal(ent?.A_o,'AVAILABLE');assert.ok(ent.signature);
 const ev={event_id:sequence('evt',800),event_type:'transaction.completed',data:{}};
 const hook=await call('webhooks/paddle',{method:'POST',headers:{'paddle-signature':signed(ev)},body:JSON.stringify(ev)});
 assert.equal(hook.status,200);
 const inbox='billing_sandbox_webhook_inbox';
 const row=await store.get(inbox,ev.event_id);assert.ok(row);
 const w=await mf.getWorker();
 const result=await w.queue('eboto-billing-inbox-sandbox',[{id:'local',timestamp:new Date(),attempts:1,body:{eventId:ev.event_id,environment:'sandbox'}}]);
 assert.equal(result.outcome,'ok');
 const done=await store.get(inbox,ev.event_id);
 assert.equal(done.status,'DEAD_LETTER');
 const cronId=sequence('evt',801);
 await store.set(inbox,cronId,{...row,eventId:cronId,status:'PENDING',dispatchStatus:'DISPATCHED',nextRetryAtMs:0,leaseId:null,leaseUntilMs:null,attempts:0});
 const cron=await w.scheduled({scheduledTime:Date.UTC(2026,10,10,5,15),cron:'*/15 * * * *'});
 assert.equal((await store.get(inbox,cronId)).status,'DEAD_LETTER');
 assert.deepEqual(denied,[]);
 assert.equal(cron.outcome,'ok');
 out('workerd',{signedEntitlement:ent.A_o,counts:counts(),queue:result.outcome,cron:cron.outcome,cachePreviews:1,observedTerminal:done.status});
 console.log('workerd entrypoint, distributed limiter, cache, queue, cron OK');
}finally{await mf.dispose()}
