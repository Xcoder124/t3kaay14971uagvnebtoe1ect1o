import test from 'node:test';
import assert from 'node:assert/strict';
import { QrRecoveryService } from '../src/lib/qr-recovery.js';
import { buildSetWrite, firestoreDocName, firestoreCommit } from '../src/lib/firebase.js';
import { electionScopeGuard } from '../src/lib/election-scope.js';
const eid='TestElect1';
function fixture(t,{enabled=true,change,fail=false,r2fail=false}={}) {
 const env={FIREBASE_PROJECT_ID:'demo-offline-only',EBOTO_CACHE:{get:async()=> 'fake'},BACKUP_BUCKET:{put:async()=>{if(r2fail)throw Error('mock R2 failure')}}};
 const db=new Map(); let version=0, commits=0; const name=p=>firestoreDocName(env,p);
 const seed=(p,obj)=>{const d=buildSetWrite(env,p,obj).update; d.updateTime=String(++version); db.set(d.name,d);};
 seed('settings/electionStatus',{electionId:eid}); seed('settings/qrSecurity',{electionId:'epoch'}); seed('qr_keys/1234abcd',{status:'ACTIVE'}); seed('voters/v',{hasVoted:false});
 for(const c of ['c1','c2'])seed('qr_credentials/'+c,{electionId:eid,qrEpoch:'epoch',status:'ISSUED'});
 const scope={electionId:eid,_updateTime:db.get(name('settings/electionStatus')).updateTime};
 const original=globalThis.fetch; t.after(()=>{globalThis.fetch=original});
 globalThis.fetch=async(url,opt={})=>{const u=new URL(url); assert.equal(u.hostname,'firestore.googleapis.com'); assert.ok(u.pathname.includes('/projects/demo-offline-only/')); const p=u.pathname.slice(4); const response=(obj,status=200)=>new Response(JSON.stringify(obj),{status});
 if(!p.endsWith(':commit'))return db.has(p)?response(db.get(p)):response({},404);
 commits++; if(change&&commits===1)change(seed); if(fail)return response({error:{message:'FAILED_PRECONDITION'}},400);
 const {writes}=JSON.parse(opt.body); for(const w of writes){const d=db.get(w.update?.name||w.verify||w.delete),c=w.currentDocument;if(c&&(('exists'in c&&c.exists!==!!d)||('updateTime'in c&&c.updateTime!==d?.updateTime)))return response({error:{message:'FAILED_PRECONDITION'}},400);}
 for(const w of writes){if(w.update){const old=db.get(w.update.name);db.set(w.update.name,{...w.update,fields:w.updateMask?{...old?.fields,...w.update.fields}:w.update.fields,updateTime:String(++version)});}else if(w.delete)db.delete(w.delete);}
 return response({writeResults:writes.map(()=>({}))});};
 let seq=0; const service=new QrRecoveryService({env,enableOfficialRecovery:enabled,sealReceipt:x=>x,buildLedgerWrites:async({voterDoc,scope})=>{const receipt='ballot'+(++seq);return {writes:[electionScopeGuard(env,scope),buildSetWrite(env,'votes/'+receipt,{electionId:eid},{currentDocument:{exists:false}}),buildSetWrite(env,'voters/v',{hasVoted:true,votedElectionId:eid},{currentDocument:{updateTime:voterDoc._updateTime}})],led:{receipt,hash:'mock',shardId:'mock'}};}});
 service.verify=async c=>({ok:true,checks:[],ctx:{F:{cid:c,txIdHex:c,kid:"1234abcd"},credRec:{voterId:'v'},scope,meta:{_updateTime:db.get(name("qr_keys/1234abcd")).updateTime},settings:{_updateTime:db.get(name("settings/qrSecurity")).updateTime,electionId:'epoch',assistedReceiptTtlMinutes:15}}}); service.reconcile=async()=>({decision:'ACCEPT',grade:11,selections:{}});
 return {service,env,seed,db,name,scope,ballots:()=>[...db.keys()].filter(k=>k.includes('/votes/')).length,commits:()=>commits};
}
test('default safety gate blocks concurrent recording',async t=>{const f=fixture(t,{enabled:false});await Promise.all([f.service.process('c1'),f.service.process('c1')]);assert.equal(f.commits(),0);assert.equal(f.ballots(),0)});
test('same credential concurrent redemption',async t=>{const f=fixture(t);await Promise.all([f.service.process('c1'),f.service.process('c1')]);assert.equal(f.ballots(),1)});
test('different credentials same voter',async t=>{const f=fixture(t);await Promise.all([f.service.process('c1'),f.service.process('c2')]);assert.equal(f.ballots(),1)});
test('election version changes before commit',async t=>{const f=fixture(t,{change:s=>s('settings/electionStatus',{electionId:'OtherElect'})});await f.service.process('c1');assert.equal(f.ballots(),0)});
test('credential changes before commit',async t=>{const f=fixture(t,{change:s=>s('qr_credentials/c1',{status:'REVOKED'})});await f.service.process('c1');assert.equal(f.ballots(),0)});
test('key revocation before commit must block ballot',async t=>{const f=fixture(t,{change:s=>s('qr_keys/1234abcd',{status:'REVOKED'})});await f.service.process('c1');assert.equal(f.ballots(),0)});
test('QR epoch change before commit must block ballot',async t=>{const f=fixture(t,{change:s=>s('settings/qrSecurity',{electionId:'new'})});await f.service.process('c1');assert.equal(f.ballots(),0)});
test('failed commit leaves ballot and participation unchanged',async t=>{const f=fixture(t,{fail:true});await f.service.process('c1');assert.equal(f.ballots(),0);assert.equal(f.db.get(f.name('voters/v')).fields.hasVoted.booleanValue,false)});
test('normal vote version conflict prevents assisted duplicate (simulated normal writer)',async t=>{const f=fixture(t,{change:s=>{s('voters/v',{hasVoted:true,votedElectionId:eid});s('votes/normal',{electionId:eid})}});await f.service.process('c1');assert.equal(f.ballots(),1)});
test('R2 failure retains atomic durable receipt and reports mirror failure',async t=>{const f=fixture(t,{r2fail:true});const r=await f.service.process('c1');assert.equal(f.ballots(),1);assert.equal(r.success,true);assert.equal(r.receiptMirror,'UNAVAILABLE');assert.equal(r.receiptRecovery,'DURABLE');assert.ok(f.db.get(f.name('receipt_recovery/v')))});
