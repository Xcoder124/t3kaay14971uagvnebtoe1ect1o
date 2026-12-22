import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
export const names=['FIREBASE_PROJECT_ID','FIREBASE_API_KEY','FIREBASE_CLIENT_EMAIL','FIREBASE_PRIVATE_KEY','FIREBASE_DATABASE_URL','JWT_SECRET','ADMIN_KEY','ADMIN_HASH','PADDLE_SANDBOX_API_KEY','PADDLE_SANDBOX_WEBHOOK_SECRET','PADDLE_SANDBOX_CLIENT_TOKEN','PADDLE_SANDBOX_PRODUCT_IDS','ENTITLEMENT_SIGNING_SECRET','TURNSTILE_SECRET','VOTE_SIGN_SECRET','LVN_SECRET','LVN_ENCRYPTION_KEY','CANDIDATE_SECRET','QR_KEY_WRAP_SECRET','BACKUP_SECRET'];
const safety={PADDLE_ENVIRONMENT:'sandbox',BILLING_COLLECTION_PREFIX:'billing_sandbox',BILLING_LIVE_ENABLED:'false',BILLING_ENFORCEMENT_MODE:'audit',BILLING_CHECKOUT_SUSPENDED:'false',BILLING_RAW_PAYLOAD_RETENTION_DAYS:'14',PADDLE_WEBHOOK_TOLERANCE_SEC:'300',TRUST_CF_HEADERS:'true'};
function valid(ok){if(!ok)throw Error('Staging input rejected. Check authorization, isolated project, bindings, origins, credential type and products. Values suppressed.')}
function generate(e){
 const id=e.FIREBASE_PROJECT_ID,queue='eboto-billing-inbox-sandbox';
 valid(names.every(k=>typeof e[k]==='string'&&e[k].trim()));
 valid(e.AUTHORIZED_STAGING_PROJECT===id&&id!==e.PRODUCTION_PROJECT_ID&&/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(id)&&e.PRODUCTION_PROJECT_ID);
 valid(e.FIREBASE_CLIENT_EMAIL.endsWith('@'+id+'.iam.gserviceaccount.com'));
 valid(/^https:\/\/[a-z0-9.-]+$/.test(e.FIREBASE_DATABASE_URL)&&[id,id+'-default-rtdb'].includes(new URL(e.FIREBASE_DATABASE_URL).hostname.split('.')[0])&&/\.(firebaseio\.com|firebasedatabase\.app)$/.test(e.FIREBASE_DATABASE_URL));
 valid(Object.entries(safety).every(([k,v])=>e[k]===undefined||e[k]===v));
 valid(!Object.keys(e).some(k=>/^PADDLE_(LIVE_|API_|CLIENT_TOKEN|WEBHOOK_SECRET|PRODUCT_IDS)/.test(k)));
 valid(e.PADDLE_SANDBOX_CLIENT_TOKEN.startsWith('test_')&&e.PADDLE_SANDBOX_API_KEY.startsWith('pdl_sdbx_'));
 let products;
 try{products=JSON.parse(e.PADDLE_SANDBOX_PRODUCT_IDS)}catch{valid(false)}
 valid(['essential','standard','professional','institutional'].every(k=>/^pro_[a-z0-9]{26}$/.test(products?.[k])));
 valid(/^[a-f0-9]{32}$/.test(e.STAGING_KV_ID)&&/^[a-z0-9-]{3,63}$/.test(e.STAGING_R2_BUCKET));
 for(const key of ['STAGING_WEB_ORIGIN','STAGING_WORKER_ORIGIN'])valid(/^https:\/\/[a-z0-9.-]+$/.test(e[key]));
 valid(e.AUTHORIZED_WEB_ORIGIN===e.STAGING_WEB_ORIGIN&&e.AUTHORIZED_WORKER_ORIGIN===e.STAGING_WORKER_ORIGIN);
 return {name:'eboto-paywall-sandbox',main:'src/index.js',compatibility_date:'2026-12-01',compatibility_flags:['nodejs_compat'],workers_dev:false,preview_urls:false,
 vars:{...safety,NODE_ENV:'production',ALLOWED_ORIGINS:e.STAGING_WEB_ORIGIN},
 kv_namespaces:[{binding:'EBOTO_CACHE',id:e.STAGING_KV_ID}],r2_buckets:[{binding:'BACKUP_BUCKET',bucket_name:e.STAGING_R2_BUCKET}],
 durable_objects:{bindings:[{name:'AUTH_STATE',class_name:'AuthState'}]},migrations:[{tag:'v1',new_sqlite_classes:['AuthState']}],
 triggers:{crons:['*/15 * * * *']},queues:{producers:[{binding:'BILLING_QUEUE',queue}],consumers:[{queue,max_batch_size:10,max_batch_timeout:5,max_retries:5}]}};
}
const mode=process.argv[2];
if(mode==='selftest'){
 const demo={...Object.fromEntries(names.map(n=>[n,randomUUID()])),FIREBASE_PROJECT_ID:'demo-qa',AUTHORIZED_STAGING_PROJECT:'demo-qa',PRODUCTION_PROJECT_ID:'different',
 FIREBASE_CLIENT_EMAIL:'qa@demo-qa.iam.gserviceaccount.com',FIREBASE_DATABASE_URL:'https://demo-qa-default-rtdb.firebaseio.com',STAGING_KV_ID:'a'.repeat(32),STAGING_R2_BUCKET:'demo-qa-only',
 STAGING_WEB_ORIGIN:'https://web.invalid',AUTHORIZED_WEB_ORIGIN:'https://web.invalid',STAGING_WORKER_ORIGIN:'https://worker.invalid',AUTHORIZED_WORKER_ORIGIN:'https://worker.invalid',
 PADDLE_SANDBOX_API_KEY:'pdl_sdbx_'+randomUUID(),PADDLE_SANDBOX_CLIENT_TOKEN:'test_'+randomUUID(),
 PADDLE_SANDBOX_PRODUCT_IDS:JSON.stringify(Object.fromEntries(['essential','standard','professional','institutional'].map((k,i)=>[k,'pro_'+String(i).repeat(26)])))};
 const cfg=generate(demo);
 assert.equal(cfg.vars.BILLING_ENFORCEMENT_MODE,'audit');
 for(const k of names)assert.ok(!JSON.stringify(cfg).includes(demo[k])||k==='FIREBASE_PROJECT_ID');
 for(const bad of [{BILLING_LIVE_ENABLED:'true'},{PADDLE_LIVE_API_KEY:'invalid'},{FIREBASE_PROJECT_ID:'different'},{PADDLE_SANDBOX_CLIENT_TOKEN:'live_invalid'},{ENTITLEMENT_SIGNING_SECRET:''},{STAGING_WEB_ORIGIN:'http://example.invalid'}])assert.throws(()=>generate({...demo,...bad}));
 console.log('Offline staging config checks passed. No network requests.');
}else if(mode==='prepare'){
 const cfg=generate(process.env);
 const indexes=JSON.parse(readFileSync('firestore.indexes.json')).indexes.filter(i=>i.collectionGroup.startsWith('billing_sandbox_')&&i.fields.length>1);
 valid(indexes.length===6);
 writeFileSync('wrangler.staging.json',JSON.stringify(cfg,null,2),{flag:'wx'});
 writeFileSync('firestore.staging.indexes.json',JSON.stringify({indexes,fieldOverrides:[]},null,2),{flag:'wx'});
 console.log('Wrote non-secret binding and index inputs. No deployment.');
}else if(mode==='verify'){
 const cfg=generate(process.env);
 valid(JSON.stringify(JSON.parse(readFileSync('wrangler.staging.json')))===JSON.stringify(cfg));
 valid(process.env.AUTHORIZED_STAGING_CHECK==='yes');
 const url=process.env.STAGING_WEB_ORIGIN;
 const fetchLocal=p=>fetch(url+p,{redirect:'error',signal:AbortSignal.timeout(10000)});
 const res=await fetchLocal('/api/eboto/api/firebase-config');
 valid(res.ok&&(await res.json()).projectId===process.env.FIREBASE_PROJECT_ID);
 valid((await fetchLocal('/api/eboto/api/billing/config')).status===401);
 valid((await fetchLocal('/pr.html')).ok);
 console.log('Staging public configuration and unauthenticated status verified.');
}else throw Error('Use selftest, prepare or verify');
