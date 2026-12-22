import {localOnly} from './safety.mjs';
localOnly(process.env);
import {createHmac,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {writeFileSync,mkdirSync} from 'node:fs';
export const project='demo-eboto-integration', host='127.0.0.1:18222';
export const base='http://'+host+'/v1/projects/'+project+'/databases/(default)/documents';
export const native=globalThis.fetch;
export const out=(name,obj)=>{
  mkdirSync('observations',{recursive:true});
  writeFileSync('observations/'+name+'.json',JSON.stringify(obj,null,2)+'\n');
};
export const env={
 FIREBASE_PROJECT_ID:project,FIREBASE_API_KEY:'synthetic',FIREBASE_CLIENT_EMAIL:'qa@example.invalid',
 EBOTO_CACHE:{get:async key=>key.startsWith('google_oauth:')?'owner':null,put:async()=>{}},
 PADDLE_ENVIRONMENT:'sandbox',BILLING_LIVE_ENABLED:'false',BILLING_ENFORCEMENT_MODE:'audit',
 BILLING_COLLECTION_PREFIX:'billing_sandbox',PADDLE_SANDBOX_API_KEY:randomUUID(),
 PADDLE_SANDBOX_WEBHOOK_SECRET:randomUUID(),PADDLE_SANDBOX_CLIENT_TOKEN:'test_'+randomUUID(),
 ENTITLEMENT_SIGNING_SECRET:randomUUID(),BILLING_PPP_URL:'https://ppp.invalid/',
 PADDLE_SANDBOX_PRODUCT_IDS:JSON.stringify(Object.fromEntries(['essential','standard','professional','institutional'].map((p,i)=>[p,'pro_'+String(i+1).repeat(26)]))),
 BILLING_QUEUE:{async send(body){q.push(body)}}
};
export const q=[],transactions=new Map(),adjustments=new Map(),trace=[],fault={},denied=[];
export const reset=async()=>{
 const r=await native('http://'+host+'/emulator/v1/projects/'+project+'/databases/(default)/documents',{method:'DELETE',headers:{Authorization:'Bearer owner'},redirect:'error'});
 assert.ok(r.ok);trace.length=q.length=0;transactions.clear();adjustments.clear();
};
const expires=Math.floor(Date.now()/1000)+3600;
export const token=uid=>'test.'+Buffer.from(JSON.stringify({sub:uid,exp:expires,aud:project,iss:'https://securetoken.google.com/'+project})).toString('base64url')+'.local';
export const sequence=(kind,i)=>kind+'_'+String(i).padStart(26,'0');
export function signed(data,secret=env.PADDLE_SANDBOX_WEBHOOK_SECRET,age=0){
 const t=Math.floor(Date.now()/1000)-age;
 return 'ts='+t+';h1='+createHmac('sha256',secret).update(t+':'+JSON.stringify(data)).digest('hex');
}
export async function transport(input,init={}){
 if(input instanceof Request)init={method:input.method,headers:input.headers,body:input.body?await input.text():undefined};
 const u=new URL(typeof input==='string'?input:input.url);
 const body=init.body?JSON.parse(init.body):{};
 const event={ms:performance.now(),kind:'unknown'};
 trace.push(event);
 if(u.hostname==='firestore.googleapis.com'&&u.pathname.startsWith('/v1/projects/'+project+'/databases/(default)/documents')){
  const writes=body.writes;
  event.kind=writes?'commit':body.structuredQuery?'query':'get';
  if(writes)event.documents=writes.length;
  const path=u.pathname.split('/documents')[1];
  const before=await fault.before?.(event.kind,body,path);
  if(before)return before;
  const res=await native(base+path+u.search,{...init,redirect:'error'});
  event.status=res.status;
  if(body.structuredQuery&&res.ok)event.rows=(await res.clone().json()).filter(x=>x.document).length;
  await fault.after?.(event.kind,body,path,res);
  return res;
 }
 if(u.origin==="http://127.0.0.1:19222"){event.kind="rtdb";return native(u.origin+u.pathname+"?ns="+project+"-default-rtdb",{...init,redirect:"error"})}
 if(u.hostname==='identitytoolkit.googleapis.com'){
  event.kind='auth';
  const uid=JSON.parse(Buffer.from(body.idToken.split('.')[1],'base64url')).sub;
  return Response.json({users:[{localId:uid,email:uid+'@example.invalid',emailVerified:uid!=='unverified',customAttributes:JSON.stringify({institutionId:'org-'+uid})}]});
 }
 if(u.hostname==='open.er-api.com'){
  event.kind='fx';await fault.fx?.();
  return Response.json({result:'success',base_code:'PHP',time_last_update_unix:Math.floor(Date.now()/1000),rates:{USD:0.017,JPY:2.6}});
 }
 if(u.hostname==='ppp.invalid'||u.hostname==='www.imf.org'||u.pathname.endsWith('/pricing/ppp')){
  event.kind='ppp';return Response.json({values:{PPPEX:{PHL:{2026:20},USA:{2026:1.04},JPN:{2026:104}}}});
 }
 if(u.hostname==='sandbox-api.paddle.com'){
  const path=u.pathname;
  event.kind=path.endsWith('/preview')?'preview':path==='/transactions'?(init.method==='POST'?'create':'list'):path==='/adjustments'?'adjustments':'canonical';
  const reply=await fault.provider?.(event.kind);
  if(reply)return reply;
  if(['preview','create'].includes(event.kind)){
   const amount=body.items[0].price.unit_price.amount;
   const data={...body,id:sequence('txn',transactions.size+1),status:'ready',address:body.address||{country_code:'PH'},updated_at:new Date().toISOString(),details:{totals:{currency_code:body.currency_code,subtotal:amount,total:amount,grand_total:amount,discount:'0',tax:'0',credit:'0',balance:'0'}}};
   if(event.kind==='create'){transactions.set(data.id,data);await fault.created?.();}
   return Response.json({data});
  }
  if(event.kind==='adjustments')return Response.json({data:adjustments.get(u.searchParams.get('transaction_id'))||[],meta:{pagination:{has_more:false}}});
  if(event.kind==='list')return Response.json({data:[...transactions.values()],meta:{pagination:{has_more:false}}});
  if(transactions.has(path.split('/').at(-1)))return Response.json({data:transactions.get(path.split('/').at(-1))});
 }
 denied.push(event.kind);throw Error('Unrecognized outbound request blocked');
}
globalThis.fetch=transport;
let ip=0;
export async function request(worker,path,body,uid='customer',headers={},bindings=env){
 const r=await worker.fetch(new Request('https://local.invalid/api/billing'+path,{
  method:body===undefined?'GET':'POST',body:JSON.stringify(body),
  headers:{...(uid?{Authorization:'Bearer '+token(uid)}:{}),'Content-Type':'application/json','CF-Connecting-IP':'192.0.'+Math.floor(ip/250)+'.'+(++ip%250),...headers}
 }),bindings,{waitUntil(p){p.catch(()=>{})}});
 return {status:r.status,...await r.json()};
}
export const counts=()=>Object.fromEntries([...new Set(trace.map(e=>e.kind))].map(k=>[k,trace.filter(e=>e.kind===k).length]));
