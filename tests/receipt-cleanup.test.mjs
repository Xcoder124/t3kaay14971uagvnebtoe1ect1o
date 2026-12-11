import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupExpiredReceipts } from '../src/lib/receipt-cleanup.js';
import { buildSetWrite } from '../src/lib/firebase.js';
import { sealJson, openSealedJson } from '../src/lib/crypto.js';
const env={FIREBASE_PROJECT_ID:'demo-offline-only', EBOTO_CACHE:{get:async()=> 'fake'}, VOTE_SIGN_SECRET:'test-only-not-production'};
const now=100000;
function fixture(t, conflict=false){
 const db=new Map(); let commits=0;
 const seed=(path,fields,version='v1')=>{const d=buildSetWrite(env,path,fields).update; d.updateTime=version;db.set(d.name,d);return d.name};
 const old=globalThis.fetch;t.after(()=>globalThis.fetch=old);
 globalThis.fetch=async(url,opt)=>{const u=new URL(url);assert.equal(u.hostname,'firestore.googleapis.com');assert.ok(u.pathname.includes('/projects/demo-offline-only/'));const body=JSON.parse(opt.body);const res=(x,status=200)=>new Response(JSON.stringify(x),{status});
 if(u.pathname.endsWith(':runQuery')){assert.equal(body.structuredQuery.from[0].collectionId,'receipt_recovery');assert.equal(body.structuredQuery.limit,50);assert.equal(body.structuredQuery.where.fieldFilter.op,'LESS_THAN_OR_EQUAL');return res([...db.values()].filter(d=>d.name.includes('/receipt_recovery/')&&Number(d.fields.expiresAtMs?.integerValue)<=now).slice(0,50).map(document=>({document})));}
 assert.ok(u.pathname.endsWith(':commit'));commits++;if(conflict){const d=db.get(body.writes[0].delete);d.updateTime='v2';d.fields.expiresAtMs={integerValue:String(now+1000)};}
 for(const w of body.writes){assert.ok(w.delete.includes('/receipt_recovery/'));if(db.get(w.delete)?.updateTime!==w.currentDocument.updateTime)return res({error:{status:'FAILED_PRECONDITION',message:'version conflict'}},400);}
 for(const w of body.writes)db.delete(w.delete);return res({writeResults:body.writes.map(()=>({}))});};return {db,seed,commits:()=>commits};
}
test('expired and boundary records removed; live receipts and ballots preserved; repeat safe',async t=>{const f=fixture(t);const a=f.seed('receipt_recovery/a',{expiresAtMs:now-1,sealed:'x'}),b=f.seed('receipt_recovery/b',{expiresAtMs:now,sealed:'x'}),c=f.seed('receipt_recovery/c',{expiresAtMs:now+1,sealed:'x'}),d=f.seed('votes/a',{expiresAtMs:1,sealed:'x'});assert.equal((await cleanupExpiredReceipts(env,now)).deleted,2);assert.ok(!f.db.has(a)&&!f.db.has(b)&&f.db.has(c)&&f.db.has(d));assert.equal((await cleanupExpiredReceipts(env,now)).deleted,0);assert.equal(f.commits(),1)});
test('concurrent renewal aborts deletion',async t=>{const f=fixture(t,true);const a=f.seed('receipt_recovery/a',{expiresAtMs:now,sealed:'x'});await assert.rejects(cleanupExpiredReceipts(env,now),/version conflict/);assert.ok(f.db.has(a));});
test('batch limited to 50',async t=>{const f=fixture(t);for(let i=0;i<60;i++)f.seed('receipt_recovery/'+i,{expiresAtMs:now,sealed:'x'});assert.equal((await cleanupExpiredReceipts(env,now)).deleted,50);assert.equal(f.db.size,10)});
test('malformed records skipped',async t=>{const f=fixture(t);f.seed('receipt_recovery/a',{expiresAtMs:0,sealed:'x'});f.seed('receipt_recovery/b',{expiresAtMs:now});assert.equal((await cleanupExpiredReceipts(env,now)).deleted,0);assert.equal(f.commits(),0)});
test('real receipt encryption roundtrip and tamper rejection',()=>{const data={receipt:'test',voterId:'v',electionId:'TestElect1'};const sealed=sealJson(env,data);assert.deepEqual(openSealedJson(env,sealed),data);const parts=sealed.split(':');parts[1]=(parts[1][0]==='0'?'1':'0')+parts[1].slice(1);assert.equal(openSealedJson(env,parts.join(':')),null);});
