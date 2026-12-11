import test from 'node:test';
import assert from 'node:assert/strict';
import { firestoreGet, firestoreCommit, buildSetWrite, firestoreList } from '../src/lib/firebase.js';
import { electionScopeGuard } from '../src/lib/election-scope.js';
import { cleanupExpiredReceipts } from '../src/lib/receipt-cleanup.js';
import { QrRecoveryService } from '../src/lib/qr-recovery.js';
const project='demo-eboto-integration';
const host='127.0.0.1:8080';
assert.equal(process.env.FIRESTORE_EMULATOR_HOST,host);
assert.equal(process.env.GCLOUD_PROJECT,project);
assert.equal(process.env.GOOGLE_CLOUD_PROJECT,project);
for(const key of ['GOOGLE_APPLICATION_CREDENTIALS','FIREBASE_TOKEN','FIREBASE_PRIVATE_KEY','FIREBASE_CLIENT_EMAIL','GOOGLE_GHA_CREDS_PATH']) assert.ok(!process.env[key],`Unexpected credential: ${key}`);
const nativeFetch=globalThis.fetch;
const prefix=`/v1/projects/${project}/databases/(default)/documents`;
let beforeCommit;
globalThis.fetch=async (input,options={})=>{
 const u=new URL(input); assert.equal(u.origin,'https://firestore.googleapis.com');
 assert.ok(u.pathname===prefix || u.pathname.startsWith(prefix+'/') || u.pathname.startsWith(prefix+':'));
 if(u.pathname.endsWith(':commit') && beforeCommit){const hook=beforeCommit;beforeCommit=null;await hook();}
 const headers=new Headers(options.headers);headers.set('Authorization','Bearer owner');
 return nativeFetch(`http://${host}${u.pathname}${u.search}`,{...options,headers,redirect:'error'});
};
const env={FIREBASE_PROJECT_ID:project,EBOTO_CACHE:{get:async()=> 'owner'},BACKUP_BUCKET:{put:async()=>{throw Error('simulated mirror outage')}}};
const eid='TestElect1';
const seed=(p,data)=>firestoreCommit(env,[buildSetWrite(env,p,data,{merge:false})]);
async function reset(){beforeCommit=null;const r=await nativeFetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`,{method:'DELETE',redirect:'error'});assert.ok(r.ok,await r.text());}
async function fixture(){await reset();await seed('settings/electionStatus',{electionId:eid});await seed('settings/qrSecurity',{electionId:'epoch'});await seed('qr_keys/1234abcd',{status:'ACTIVE'});await seed('voters/v',{hasVoted:false});for(const c of ['c1','c2'])await seed('qr_credentials/'+c,{electionId:eid,qrEpoch:'epoch',status:'ISSUED'});
 const scope=await firestoreGet(env,'settings/electionStatus');const meta=await firestoreGet(env,'qr_keys/1234abcd');const settings=await firestoreGet(env,'settings/qrSecurity');let seq=0;
 const service=new QrRecoveryService({env,enableOfficialRecovery:true,sealReceipt:x=>JSON.stringify(x),buildLedgerWrites:async({voterDoc,scope})=>{const receipt='ballot'+(++seq);return {writes:[electionScopeGuard(env,scope),buildSetWrite(env,'votes/'+receipt,{electionId:eid},{currentDocument:{exists:false}}),buildSetWrite(env,'voters/v',{hasVoted:true,votedElectionId:eid},{currentDocument:{updateTime:voterDoc._updateTime}})],led:{receipt,hash:'fixture',shardId:'fixture'}};}});
 service.verify=async c=>({ok:true,checks:[],ctx:{F:{cid:c,txIdHex:c,kid:'1234abcd'},credRec:{voterId:'v'},scope,meta,settings:{...settings,assistedReceiptTtlMinutes:15}}});service.reconcile=async()=>({decision:'ACCEPT',grade:11,selections:{}});return service;
}
const ballots=async()=> (await firestoreList(env,'votes')).length;
test('same credential concurrent redemption',async()=>{const s=await fixture();await Promise.all([s.process('c1'),s.process('c1')]);assert.equal(await ballots(),1);});
test('different credentials same voter',async()=>{const s=await fixture();await Promise.all([s.process('c1'),s.process('c2')]);assert.equal(await ballots(),1);});
for(const [path,data] of [['settings/electionStatus',{electionId:'OtherElect'}],['settings/qrSecurity',{electionId:'new'}],['qr_keys/1234abcd',{status:'REVOKED'}],['qr_credentials/c1',{status:'REVOKED'}]])test(`stale version: ${path}`,async()=>{const s=await fixture();beforeCommit=()=>seed(path,data);await s.process('c1');assert.equal(await ballots(),0);assert.equal((await firestoreGet(env,'voters/v')).hasVoted,false);});
test('normal writer conflict',async()=>{const s=await fixture();beforeCommit=async()=>{await firestoreCommit(env,[buildSetWrite(env,'votes/normal',{electionId:eid}),buildSetWrite(env,'voters/v',{hasVoted:true,votedElectionId:eid})]);};await s.process('c1');assert.equal(await ballots(),1);});
test('durable recovery survives mirror failure',async()=>{const s=await fixture();const r=await s.process('c1');assert.equal(r.success,true);assert.equal(r.receiptMirror,'UNAVAILABLE');assert.ok(await firestoreGet(env,'receipt_recovery/v'));assert.equal(await ballots(),1);});
test('cleanup preserves live receipt and ballot',async()=>{await reset();await seed('receipt_recovery/a',{expiresAtMs:100,sealed:'x'});await seed('receipt_recovery/b',{expiresAtMs:300,sealed:'x'});await seed('votes/a',{expiresAtMs:100});assert.equal((await cleanupExpiredReceipts(env,200)).deleted,1);assert.equal(await firestoreGet(env,'receipt_recovery/a'),null);assert.ok(await firestoreGet(env,'receipt_recovery/b'));assert.equal(await ballots(),1);});
test('renewal prevents deletion',async()=>{await reset();await seed('receipt_recovery/a',{expiresAtMs:100,sealed:'x'});beforeCommit=()=>seed('receipt_recovery/a',{expiresAtMs:300,sealed:'x'});await assert.rejects(cleanupExpiredReceipts(env,200));assert.equal((await firestoreGet(env,'receipt_recovery/a')).expiresAtMs,300);});
