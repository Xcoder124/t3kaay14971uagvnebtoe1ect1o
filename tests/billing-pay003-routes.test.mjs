// Offline integration test of actual route handlers with explicitly mocked services.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,cp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHmac} from 'node:crypto';
test('authenticated order lifecycle, tamper rejection, reconciliation and refund',async()=>{
 const root=await mkdtemp(join(tmpdir(),'pay003-test-')),originalFetch=globalThis.fetch;
 try{
 await mkdir(join(root,'src/middleware'),{recursive:true});
 await mkdir(join(root,'src/lib'),{recursive:true});
 await mkdir(join(root,'src/routes'),{recursive:true});
 await writeFile(join(root,'package.json'),'{"type":"module"}');
 for(const path of ['lib/billing-core.js','lib/regional-pricing.js','routes/billing.js'])await cp(new URL('../src/'+path,import.meta.url),join(root,'src',path));
 await writeFile(join(root,'src/middleware/auth.js'),"export const checkRateLimitKV=async()=>({limited:false});export const getClientIp=()=> 'test';");
 await writeFile(join(root,'src/lib/firebase.js'),`
 const docs=new Map();let v=0;
 const val=x=>x===null?{nullValue:null}:typeof x==='number'?(Number.isInteger(x)?{integerValue:String(x)}:{doubleValue:x}):typeof x==='boolean'?{booleanValue:x}:typeof x==='string'?{stringValue:x}:Array.isArray(x)?{arrayValue:{values:x.map(val)}}:{mapValue:{fields:Object.fromEntries(Object.entries(x).map(([k,v])=>[k,val(v)]))}};
 export const firestoreGet=async(e,p,o)=>{const d=docs.get(p);return !d?null:o?.raw?{updateTime:d.v,fields:Object.fromEntries(Object.entries(d.data).map(([k,x])=>[k,val(x)]))}:structuredClone(d.data)};
 export const buildSetWrite=(e,p,data,o={})=>({p,data,o});
 export const firestoreCommit=async(e,writes)=>{for(const {p,o}of writes){const d=docs.get(p);if(o.currentDocument?.exists===false&&d||o.currentDocument?.updateTime&&o.currentDocument.updateTime!==d?.v)throw Error('CONFLICT')}for(const {p,data,o}of writes){docs.set(p,{v:String(++v),data:o.merge===false?structuredClone(data):{...docs.get(p)?.data,...structuredClone(data)}})}};
 export const verifyFirebaseIdToken=async(e,t)=>({uid:t,email:t+'@example.test',emailVerified:true});
 `);
 const {registerBillingRoutes}=await import(pathToFileURL(join(root,'src/routes/billing.js')));
 const routes=new Map(),app={get:(p,...h)=>routes.set('GET '+p,h),post:(p,...h)=>routes.set('POST '+p,h)};
 registerBillingRoutes(app);
 const env={PADDLE_ENVIRONMENT:'sandbox',PADDLE_SANDBOX_API_KEY:'fixture',PADDLE_SANDBOX_WEBHOOK_SECRET:'fixture-signature',PADDLE_SANDBOX_PRODUCT_IDS:JSON.stringify({standard:'pro_'+'a'.repeat(26)})};
 let providerTx,creates=0,adjustments=[];
 globalThis.fetch=async(url,opt={})=>{
  const path=new URL(url).pathname;
  assert.equal(new URL(url).host,'sandbox-api.paddle.com');
  const input=opt.body?JSON.parse(opt.body):null;
  const totals={subtotal:'45000',tax:'4900',total:'49900',currency_code:'PHP',discount:'0',credit:'0',balance:'0'};
  let data;
  if(path==='/transactions/preview')data={currency_code:'PHP',details:{totals}};
  else if(path==='/transactions'&&opt.method==='POST'){creates++;providerTx={...input,id:'txn_'+'b'.repeat(26),status:'draft',customer_id:'ctm_'+'c'.repeat(26),address_id:'add_'+'d'.repeat(26),details:{totals}};data=providerTx}
  else if(path==='/transactions/'+providerTx?.id)data=providerTx;
  else if(path.startsWith('/customers/'))data={country_code:'PH'};
  else if(path==='/adjustments')data=adjustments;
  else throw Error('Unexpected mock path: '+path);
  return Response.json({data});
 };
 async function call(method,path,{user='u1',body,headers={}}={}){
  const url=new URL(path,'https://local.test');let route=url.pathname,param;
  if(/^\/api\/billing\/orders\/[a-f0-9]{40}$/.test(route)){param=route.split('/').at(-1);route='/api/billing/orders/:id'}
  const handlers=routes.get(method+' '+route);assert.ok(handlers);
  let result;const vars=new Map();
  const c={env,req:{header:k=>headers[k]??(k==='authorization'&&user?'Bearer '+user:undefined),query:k=>url.searchParams.get(k),param:k=>param,text:async()=>typeof body==='string'?body:JSON.stringify(body)},set:(k,v)=>vars.set(k,v),get:k=>vars.get(k),json:(data,status=200)=>result={status,data}};
  async function next(i=0){if(handlers[i])await handlers[i](c,()=>next(i+1));}
  await next();return result;
 }
 const base='/api/billing';
 assert.equal((await call('GET',base+'/quote?planId=2&country=PH',{user:null})).status,401);
 const q=(await call('GET',base+'/quote?planId=2&country=PH')).data;
 assert.equal(q.price.amountMinor,49900);
 const request={planId:2,quoteId:q.quoteId,organizationName:'Example School',idempotencyKey:'12345678-1234-1234-1234-123456789012',amountMinor:1};
 assert.equal((await call('POST',base+'/orders',{body:request,user:'u2'})).status,409);
 const created=await call('POST',base+'/orders',{body:request});assert.equal(created.status,201);
 const id=created.data.order.id;assert.equal(created.data.order.price.amountMinor,49900);
 assert.equal((await call('POST',base+'/orders',{body:request})).data.order.id,id);
 assert.equal((await call('POST',base+'/orders',{body:{...request,idempotencyKey:'22345678-1234-1234-1234-123456789012'}})).status,409);
 assert.equal((await call('GET',base+'/orders/'+id,{user:'u2'})).status,404);
 assert.equal((await call('POST',base+'/checkout',{body:{orderId:id}})).status,200);
 assert.equal((await call('POST',base+'/checkout',{body:{orderId:id}})).status,200);assert.equal(creates,1);
 assert.equal((await call('POST',base+'/reconcile',{body:{orderId:id}})).data.order.status,'checkout_ready');
 providerTx.status='completed';
 adjustments=[{id:'fixture'}];assert.equal((await call('POST',base+'/reconcile',{body:{orderId:id}})).data.order.status,'checkout_ready');adjustments=[];
 assert.equal((await call('POST',base+'/reconcile',{body:{orderId:id}})).data.order.status,'paid');
 assert.equal((await call('GET',base+'/entitlements?orderId='+id)).data.active,true);
 const body=JSON.stringify({event_id:'evt_'+'e'.repeat(26),event_type:'adjustment.updated',data:{transaction_id:providerTx.id,action:'refund',status:'approved'}});
 const ts=Math.floor(Date.now()/1000),sig=createHmac('sha256',env.PADDLE_SANDBOX_WEBHOOK_SECRET).update(ts+':'+body).digest('hex');
 assert.equal((await call('POST',base+'/webhooks/paddle',{body,user:null})).status,401);
 const signed={body,user:null,headers:{'paddle-signature':`ts=${ts};h1=${sig}`}};
 assert.equal((await call('POST',base+'/webhooks/paddle',signed)).status,200);
 assert.equal((await call('POST',base+'/webhooks/paddle',signed)).data.duplicate,true);
 assert.equal((await call('GET',base+'/entitlements?orderId='+id)).data.active,false);
 assert.equal((await call('POST',base+'/reconcile',{body:{orderId:id}})).data.order.status,'refund_review');
 }finally{globalThis.fetch=originalFetch;await rm(root,{recursive:true,force:true})}
});
