import {chromium} from '@playwright/test';
import {readFileSync,existsSync} from 'node:fs';
import assert from 'node:assert/strict';
import {env,token,request,reset,transactions,sequence,signed,q,out,denied} from './local.mjs';
import worker from '../src/index.js';
import {createFirestoreBillingStore} from '../src/lib/billing-firestore.js';
const store=createFirestoreBillingStore(env);
const html=readFileSync('pr.html','utf8');
const executablePath=process.env.CHROMIUM_PATH||(existsSync('/usr/bin/chromium')?'/usr/bin/chromium':undefined);
const browser=await chromium.launch({executablePath,headless:true});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
let n=0;
const signals=[];
const results={version:browser.version(),traces:[],checks:[]};
const check=name=>{console.log(name);results.checks.push(name)};
async function until(fn){
 for(let i=0;i<350;i++){if(await fn())return;await pause(10)}
 throw Error('Browser condition timed out: '+fn.toString());
}
async function setup(fixed=0,login=true,mobile=false,uid='browser'+(++n)){
 const page=await browser.newPage({reducedMotion:'reduce',viewport:mobile?{width:390,height:844}:{width:1366,height:900},serviceWorkers:'block'});
 const sample={uid,page,mode:'',calls:[],active:0,peak:0};
 page.on('pageerror',e=>{console.log('Page error',e.message);signals.push(e.name)});
 page.setDefaultTimeout(5000);
 await page.addInitScript(({uid,tok,login})=>{
  const customer={uid,email:'qa@example.invalid',emailVerified:true,reload:async()=>{},getIdToken:async()=>tok};
  const auth={currentUser:login?customer:null,onAuthStateChanged:fn=>{queueMicrotask(fn);return ()=>{}},
    signInWithEmailAndPassword:async()=>{auth.currentUser=customer},signOut:async()=>{auth.currentUser=null}};
  window.firebase={apps:[{}],auth:()=>auth};
  window.Paddle={Environment:{set:v=>{window.sb=v}},Initialize:v=>{window.eventHook=v.eventCallback},
    Checkout:{open:v=>{window.tx=v.transactionId},close:()=>{}}};
  window.clockLog=[];window.scheduled=[];
  const raw=window.fetch;
  window.fetch=async(...args)=>{
   const path=String(args[0]);
   if(/billing\/(orders\/|reconcile)/.test(path))clockLog.push({time:Date.now(),method:path.endsWith('reconcile')?'reconcile':'status'});
   return raw(...args);
  };
 },{uid,tok:token(uid),login});
 const documentBody=fixed?html.replace(/const POLL_DELAYS=\[[\d, ]+\];/,'const POLL_DELAYS='+JSON.stringify(Array(29).fill(fixed))+';'):html;
 if(fixed)assert.notEqual(documentBody,html);
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(url.host!=='local.invalid')return route.abort();
  if(path==='/pr.html')return route.fulfill({contentType:'text/html',body:documentBody});
  if(path==='/cdn-cgi/trace')return route.fulfill({body:'loc=PH\n'});
  if(path.endsWith('/firebase-config')){
   const resp=await worker.fetch(new Request('https://local.invalid/api/firebase-config'),env,{});
   return route.fulfill({status:resp.status,json:await resp.json()});
  }
  if(!path.startsWith('/api/eboto/api/billing/'))return route.abort();
  const p=path.slice('/api/eboto/api/billing'.length)+url.search;
  const poll=p.startsWith('/orders/')||p==='/reconcile';
  if(poll){sample.active++;sample.peak=Math.max(sample.active,sample.peak)}
  try{
   if(p.startsWith('/orders/')){
    if(sample.mode==='limit'){sample.mode='';return await route.fulfill({status:429,json:{code:'BILLING_RATE_LIMIT'}})}
    if(sample.mode==='offline'){sample.mode='';return await route.abort('internetdisconnected')}
    if(sample.mode==='hold')await new Promise(resolve=>{sample.release=resolve});
   }
   const args=req.postDataJSON()??undefined;
   const res=await request(worker,p,args,uid,{Authorization:req.headers().authorization});
   if(res.order?.id)sample.id=res.order.id;
   if(res.transactionId)sample.tx=res.transactionId;
   sample.calls.push([p.split('?')[0].replace(/orders\/.+/,'orders/:id'),res.status]);
   if(res.status>=400)console.log('HTTP',res.status,res.code);
   await route.fulfill({status:res.status,json:res});
  }finally{if(poll)sample.active--}
 });
 sample.open=async()=>{
  await page.goto('https://local.invalid/pr.html');
  await page.locator('[data-ep-plan]').nth(2).evaluate(b=>b.click());
 };
 await sample.open();
 return sample;
}
async function buy(s,signIn=false){
 const {page}=s;
 if(signIn){
  await page.locator('#ep-email').fill('qa@example.invalid');
  await page.locator('[data-ep=email]').click();
 }
 await page.locator('#ep-org').fill('Qualification School');
 assert.equal(await page.locator('#ep-title').textContent(),'Review your order');
 await page.locator('[data-ep=order]').click();
 await until(()=>page.evaluate(()=>!!window.tx));
 assert.equal(await page.evaluate(()=>window.sb),'sandbox');
 assert.equal(await page.evaluate(()=>document.querySelector('#ep').getBoundingClientRect().width<=innerWidth),true);
 s.tx=await page.evaluate(()=>window.tx);
 await page.clock.install({time:new Date('2026-12-01T12:00:00Z')});
 await page.clock.pauseAt(new Date('2026-12-01T12:00:01Z'));
 await page.evaluate(()=>{
  const timer=window.setTimeout;
  window.setTimeout=(fn,ms,...args)=>{
   if(ms>=1200&&ms<=15000)scheduled.push(ms);
   return timer(fn,ms,...args);
  };
  clockLog.length=0;
 });
 s.start=await page.evaluate(()=>Date.now());
 s.trigger=()=>page.evaluate(()=>{window.eventHook({name:'checkout.completed',data:{transaction_id:window.tx}})});
 s.title=()=>page.evaluate(()=>document.querySelector('#ep-title')?.textContent);
 s.times=()=>page.evaluate(()=>clockLog);
 s.next=async()=>{
  await until(()=>page.evaluate(()=>scheduled.length>0));
  const delay=await page.evaluate(()=>scheduled.shift());
  await page.clock.runFor(delay);return delay;
 };
}
async function capture(s,review=false){
 const tx=transactions.get(s.tx);tx.status='completed';if(review)tx.address.country_code='US';
 const event={event_id:sequence('evt',transactions.size),event_type:'transaction.completed',data:{id:s.tx}};
 const r=await request(worker,'/webhooks/paddle',event,null,{'paddle-signature':signed(event)});
 assert.equal(r.status,200);
 await worker.queue({messages:[{body:q.at(-1),ack(){},retry(){throw Error('queue failed')}}]},env,{});
}
async function trial(fixed,completed){
 const s=await setup(fixed),{page}=s;
 await buy(s);await s.trigger();
 let ms=0;
 for(let i=0;i<29;i++){
  await until(()=>page.evaluate(()=>scheduled.length>0));
  const delay=await page.evaluate(()=>scheduled[0]);
  if(ms+delay>=completed)await capture(s);
  ms+=await s.next();
  if(ms>=completed)break;
 }
 await until(async()=>await s.title()==='Sandbox payment verified');
 const events=(await s.times()).map(e=>({...e,time:e.time-s.start}));
 const times=events.filter(e=>e.method==='status').map(e=>e.time);
 assert.equal(times[0],0);
 assert.equal(times.at(-1),ms);
 if(fixed)assert.ok(times.every((t,i)=>t===i*fixed));
 else assert.deepEqual(times,[0,1200,3200,6200,10700,17200,26200,38200,53200,68200,83200,98200,113200].slice(0,times.length));
 assert.equal(s.peak,1);await page.clock.runFor(60000);assert.equal((await s.times()).length,events.length);
 results.traces.push({fixed,completed,events,requests:times.length,latency:ms-completed,peak:s.peak});
 await page.close();
}
try{
 await reset();
 const s=await setup(0,false,true);
 await buy(s,true);
 check('Mobile login, invoice and Paddle sandbox initialization');
 s.mode='limit';await s.trigger();await until(()=>s.page.evaluate(()=>scheduled.length>0));
 s.mode='offline';assert.equal(await s.next(),8000);
 await until(()=>s.page.evaluate(()=>scheduled.length>0));
 await s.page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'))});
 await s.next();assert.equal((await s.times()).length,2);
 s.mode='hold';
 await s.page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new Event('online'));document.querySelector('[data-ep=refresh]')?.click()});
 await until(()=>s.release);assert.equal(s.peak,1);
 await s.page.evaluate(()=>document.querySelector('[data-ep=logout]').click());
 await until(async()=>await s.title()==='Sign in to E-Boto');
 s.release();await until(()=>!s.active);await s.page.clock.runFor(60000);
 assert.equal(await s.title(),'Sign in to E-Boto');
 await s.page.close();check('POLL-T03/04/06/07/08 rate limit, network, visibility, single flight, logout race');
 const nav=await setup();await buy(nav);await nav.trigger();
 await until(()=>nav.page.evaluate(()=>scheduled.length>0));
 await nav.page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 const countBefore=(await nav.times()).length;await nav.page.clock.runFor(30000);
 assert.equal((await nav.times()).length,countBefore);await nav.page.close();
 check('POLL-T09 pagehide cleanup');
 const pending=await setup();await buy(pending);
 await store.set('billing_sandbox_orders',pending.id,{status:'paid',P_o:'PAID',A_o:'NOT_ISSUED'},{merge:true});
 await pending.trigger();await until(async()=>await pending.title()==='Sandbox payment confirmed');
 await capture(pending);await pending.next();await until(async()=>await pending.title()==='Sandbox payment verified');
 await pending.page.close();check('POLL-T05 captured with pending entitlement');
 const rev=await setup();await buy(rev);await rev.trigger();
 await until(()=>rev.page.evaluate(()=>scheduled.length>0));
 await rev.page.reload();await rev.page.locator('[data-ep-plan]').nth(2).evaluate(b=>b.click());
 await rev.page.clock.runFor(1);await until(async()=>await rev.title()==='Verifying payment');
 await until(()=>!rev.active);
 await capture(rev,true);
 await rev.page.evaluate(()=>document.querySelector('[data-ep=refresh]').click());
 await until(async()=>await rev.title()==='Payment under review');
 const end=(await rev.times()).length;await rev.page.clock.runFor(60000);assert.equal((await rev.times()).length,end);
 await rev.page.close();
 const other=await setup(0,true,false,rev.uid);
 await other.page.getByText('Payment under review',{exact:true}).waitFor();
 await other.page.close();check('POLL-T05/09 reload, payment review, timer cleanup, second device');
 for(const ms of [1000,1300,3300,6700,10900,16500,25100]){
  for(const fixed of [0,1200,2000,3000])await trial(fixed,ms);
  out('polling',results);
 }
 check('POLL-T01/02/10 paired status GET and reconciliation traces');
 assert.deepEqual(signals,[]);assert.deepEqual(denied,[]);out('polling',results);
}finally{await browser.close()}
