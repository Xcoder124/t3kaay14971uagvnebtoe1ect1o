// One explicitly reviewed legacy test dataset. Original ballot/head documents are never changed.
// Archive copies preserve raw Firestore field types. No client-provided source paths or exclusions.
import crypto from 'node:crypto';
import {stableStringify} from './crypto.js';
import {validElectionId,electionScopeGuard} from './election-scope.js';
import {validateControl,controlGuard,buildAdministrativeCommit} from './election-control.js';
import {buildChainGuards,chainSlotsFromSnapshot} from './chain-guards.js';
import {firestoreSnapshotAnchor,firestoreList,firestoreGet,firestoreCommit,firestoreDocName,fromFirestoreDoc,buildSetWrite} from './firebase.js';

export const LEGACY_MANIFEST_PATH='settings/legacyTestArchive';
export const LEGACY_ARCHIVE_CONFIRM='ARCHIVE LEGACY TEST DATA';
export const LEGACY_NORMALIZE_CONFIRM='CLEAR ARCHIVED TEST PARTICIPATION';
export const LEGACY_PREPARE_CONFIRM='CLOSE LEGACY TEST ELECTION';
const CHUNK_SIZE=32, MAX_CHUNKS=250, MAX_COMMIT_BYTES=8*1024*1024;
const VOTE_FIELDS=['receipt','lastBallotId','ballotCommit','votedAt','votedAtMs','votedElectionId','votingStatus','integrityStatus','assistedVoted'];
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const version=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(v)&&Number.isFinite(Date.parse(v));
const digest=v=>crypto.createHash('sha256').update(stableStringify(v)).digest('hex');
const bytes=v=>Buffer.byteLength(JSON.stringify(v),'utf8');
const hasOwn=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
export class LegacyArchiveError extends Error {
 constructor(code,status=409){super(code);this.code=code;this.httpStatus=status;}
}
const fail=(code,status)=>{throw new LegacyArchiveError(code,status);};
const root=id=>{if(!validElectionId(id))fail('LEGACY_ELECTION_ID_INVALID',400);return `legacy_test_archives/${id}`;};
const chunkPath=(id,i)=>`${root(id)}/chunks/${String(i).padStart(3,'0')}`;
const copyPath=(id,e)=>`${root(id)}/records/${digest([e.collection,e.id])}`;
const verify=(env,path,doc)=>{if(!version(doc?._updateTime))fail('LEGACY_VERSION_UNAVAILABLE');return {verify:firestoreDocName(env,path),currentDocument:{updateTime:doc._updateTime}};};
const create=(env,path,data)=>buildSetWrite(env,path,data,{merge:false,currentDocument:{exists:false}});
const clean=d=>{const {_docId,_updateTime,...rest}=d;return rest;};
const sorted=rows=>[...rows].sort((a,b)=>a.collection<b.collection?-1:a.collection>b.collection?1:a.id<b.id?-1:a.id>b.id?1:0);
const idOK=id=>typeof id==='string'&&id.length>0&&id.length<=1500&&/^[A-Za-z0-9_.-]+$/.test(id)&&id!=='.'&&id!=='..';
const isLegacyBallot=r=>!validElectionId(r?.electionId);
const isLegacyVoter=r=>r?.hasVoted===true&&!validElectionId(r.votedElectionId);
const isLegacyHead=r=>typeof r?._docId==='string'&&r._docId.startsWith('chain_')&&!validElectionId(r.electionId);
const selection={votes:isLegacyBallot,voters:isLegacyVoter,_meta:isLegacyHead};
function checkIdentity(doc){if(!idOK(doc?._docId)||!version(doc._updateTime))fail('LEGACY_SOURCE_VERSION_UNAVAILABLE');}
function fingerprint(collection,doc){checkIdentity(doc);return digest({collection,doc});}
function setDigest(collection,docs){
 const seen=new Set();
 return digest(docs.map(d=>{checkIdentity(d);if(seen.has(d._docId))fail('LEGACY_DUPLICATE_SOURCE');seen.add(d._docId);return [d._docId,fingerprint(collection,d)];}).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0));
}
function sourceEntry(env,collection,raw){
 if(!hasOwn(selection,collection)||!raw||!raw.fields||typeof raw.fields!=='object'||Array.isArray(raw.fields))fail('LEGACY_SOURCE_INVALID');
 const doc=fromFirestoreDoc(raw);checkIdentity(doc);
 if(raw.name!==firestoreDocName(env,`${collection}/${doc._docId}`)||!selection[collection](doc))fail('LEGACY_SOURCE_INVALID');
 const rawFields=stableStringify(raw.fields);
 // Firestore document and HTTP commit size limits: refuse oversized evidence, never truncate.
 if(Buffer.byteLength(rawFields,'utf8')>700*1024)fail('LEGACY_SOURCE_TOO_LARGE');
 return {collection,id:doc._docId,sourceVersion:doc._updateTime,rawDigest:digest(raw.fields),fingerprint:fingerprint(collection,doc)};
}
function entryValid(e){return !!e&&hasOwn(selection,e.collection)&&idOK(e.id)&&version(e.sourceVersion)&&hex(e.rawDigest)&&hex(e.fingerprint);}
function summarize(entries){
 const ordered=sorted(entries),seen=new Set();
 for(const e of ordered){if(!entryValid(e))fail('LEGACY_ENTRY_INVALID');const key=JSON.stringify([e.collection,e.id]);if(seen.has(key))fail('LEGACY_DUPLICATE_SOURCE');seen.add(key);}
 const count=c=>ordered.filter(e=>e.collection===c).length;
 const set=c=>digest(ordered.filter(e=>e.collection===c).map(e=>[e.id,e.fingerprint]));
 return {entryCount:ordered.length,ballotCount:count('votes'),voterCount:count('voters'),headCount:count('_meta'),sourceDigest:digest(ordered),ballotSetDigest:set('votes'),voterSetDigest:set('voters'),headSetDigest:set('_meta')};
}
const summaryKeys=['entryCount','ballotCount','voterCount','headCount','sourceDigest','ballotSetDigest','voterSetDigest','headSetDigest'];
const summaryOf=d=>Object.fromEntries(summaryKeys.map(k=>[k,d?.[k]]));
function sameSummary(a,b){return stableStringify(summaryOf(a))===stableStringify(summaryOf(b));}
function validSummary(d){return !!d&&['entryCount','ballotCount','voterCount','headCount'].every(k=>Number.isSafeInteger(d[k])&&d[k]>=0)&&d.entryCount>0&&d.entryCount===d.ballotCount+d.voterCount+d.headCount&&d.entryCount<=CHUNK_SIZE*MAX_CHUNKS&&['sourceDigest','ballotSetDigest','voterSetDigest','headSetDigest'].every(k=>hex(d[k]));}
function validateClosed(snapshot,id){
 const {scope,control,readTime}=snapshot;
 if(!validElectionId(id)||scope?.electionId!==id||!version(scope._updateTime)||!version(readTime))fail('LEGACY_ELECTION_CHANGED');
 validateControl(control,id);
 const v=scope.schedule?.voting;
 if(control.mode!=='CLOSED'||scope.isLive!==false||scope.isMockElection!==false||scope.isQueue!==false||(v?.formallyClosed!==true&&!(Number.isFinite(v?.opensAtMs)&&Number.isFinite(v?.closesAtMs)&&v.closesAtMs>v.opensAtMs&&Date.parse(readTime)>=v.closesAtMs)))fail('LEGACY_ELECTION_NOT_CLOSED');
}
function assertSnapshot(snapshot,id){validateClosed(snapshot,id);if(snapshot.snapshotComplete!==true||!Array.isArray(snapshot.rawVotes)||!Array.isArray(snapshot.rawVoters)||!Array.isArray(snapshot.rawMeta))fail('LEGACY_SNAPSHOT_INCOMPLETE');}
function collectEntries(env,snapshot){
 if(snapshot.snapshotComplete!==true||!Array.isArray(snapshot.rawVotes)||!Array.isArray(snapshot.rawVoters)||!Array.isArray(snapshot.rawMeta))fail('LEGACY_SNAPSHOT_INCOMPLETE');
 const all=[];
 for(const [collection,docs] of [['votes',snapshot.rawVotes],['voters',snapshot.rawVoters],['_meta',snapshot.rawMeta]]){
  for(const raw of docs){const doc=fromFirestoreDoc(raw);if(selection[collection](doc))all.push(sourceEntry(env,collection,raw));}
 }
 const ordered=sorted(all),summary=summarize(ordered);
 if(!validSummary(summary))fail('LEGACY_EMPTY_OR_TOO_LARGE');
 return {entries:ordered,summary};
}
export function collectLegacyEntries(env,snapshot){assertSnapshot(snapshot,snapshot.scope?.electionId);return collectEntries(env,snapshot);}
function fence(env,snapshot){const heads=snapshot.rawMeta.map(fromFirestoreDoc).filter(h=>h._docId?.startsWith('chain_'));return buildChainGuards(env,snapshot.scope.electionId,chainSlotsFromSnapshot(snapshot.scope.electionId,heads,{snapshotComplete:true}));}
function checkCommit(writes){if(writes.length>400||bytes(writes)>MAX_COMMIT_BYTES)fail('LEGACY_ATOMIC_COMMIT_LIMIT');const targets=writes.map(w=>w.update?.name??w.verify??w.delete);if(new Set(targets).size!==targets.length)fail('LEGACY_DUPLICATE_WRITE');return writes;}
function validateHeader(header,id,{finalized=false}={}){
 if(!header||header._docId!==id||header.sourceElectionId!==id||header.schemaVersion!==1||header.kind!=='LEGACY_TEST_DATA'||header.status!==(finalized?'FINALIZED':'STAGING')||!validSummary(header)||!version(header._updateTime)||!version(header.scopeVersion)||!version(header.controlVersion)||!Number.isSafeInteger(header.chunkCount)||header.chunkCount!==Math.ceil(header.entryCount/CHUNK_SIZE))fail('LEGACY_ARCHIVE_STATE_INVALID');
 return header;
}
function validateDraftContext(snapshot,header,id){validateClosed(snapshot,id);validateHeader(header,id);if(snapshot.scope._updateTime!==header.scopeVersion||snapshot.control._updateTime!==header.controlVersion)fail('LEGACY_SOURCE_CHANGED');}
function validateChunk(chunk,header,index){
 if(!Number.isInteger(index)||index<0||index>=header.chunkCount||chunk?._docId!==String(index).padStart(3,'0')||chunk.index!==index||chunk.sourceElectionId!==header.sourceElectionId||!version(chunk._updateTime)||!Array.isArray(chunk.entries)||chunk.entries.length!==Math.min(CHUNK_SIZE,header.entryCount-index*CHUNK_SIZE)||!chunk.entries.every(entryValid)||chunk.entryDigest!==digest(chunk.entries)||!['PLANNED','STAGED'].includes(chunk.status))fail('LEGACY_CHUNK_INVALID');
 return chunk;
}
function assertActor(actor){if(typeof actor!=='string'||!actor||actor.length>256)fail('LEGACY_ACTOR_REQUIRED',403);}
// Migration bootstrap for an elapsed legacy test election without a control
// document. Never adopt an open schedule or an existing official scoped ledger.
function inspectPreparation(env,snapshot,id){
 const {scope,control,readTime}=snapshot;
 if(!validElectionId(id)||scope?.electionId!==id||!version(scope._updateTime)||!version(readTime)||control!==null)fail('LEGACY_PREPARATION_NOT_REQUIRED');
 if(typeof scope.isLive!=='boolean'||scope.isQueue!==false||scope.isMockElection!==false||scope.isPaused!==false||!Number.isSafeInteger(scope.configVersion)||scope.configVersion<0||scope.configVersion>=Number.MAX_SAFE_INTEGER)fail('LEGACY_PREPARATION_STATE_INVALID');
 const v=scope.schedule?.voting;
 const elapsed=Number.isFinite(v?.opensAtMs)&&Number.isFinite(v?.closesAtMs)&&v.closesAtMs>v.opensAtMs&&Date.parse(readTime)>=v.closesAtMs;
 if(!elapsed&&!(v?.formallyClosed===true&&scope.isLive===false))fail('LEGACY_ELECTION_NOT_CLOSED');
 const data=collectEntries(env,snapshot);
 if(snapshot.rawVotes.some(d=>fromFirestoreDoc(d).electionId===id)||snapshot.rawVoters.some(d=>{const v=fromFirestoreDoc(d);return v.hasVoted===true&&v.votedElectionId===id;})||snapshot.rawMeta.some(d=>{const h=fromFirestoreDoc(d);return h._docId?.startsWith('chain_')&&(h.electionId===id||h._docId.startsWith(`chain_${id}_`));}))fail('LEGACY_OFFICIAL_EVIDENCE_PRESENT');
 return data;
}
export function buildLegacyPrepare(env,snapshot,rawScope,{electionId,sourceDigest,scopeVersion,actor}={}){
 assertActor(actor);const {summary}=inspectPreparation(env,snapshot,electionId);const {scope,readTime}=snapshot;
 if(sourceDigest!==summary.sourceDigest||scopeVersion!==scope._updateTime)fail('LEGACY_PREVIEW_CHANGED');
 if(rawScope?.name!==firestoreDocName(env,'settings/electionStatus')||rawScope.updateTime!==scope._updateTime||stableStringify(fromFirestoreDoc(rawScope))!==stableStringify(scope)||!rawScope.fields)fail('LEGACY_SOURCE_CHANGED');
 const sourceFields=stableStringify(rawScope.fields);if(Buffer.byteLength(sourceFields,'utf8')>700*1024)fail('LEGACY_SOURCE_TOO_LARGE');
 const scopeUpdate={isLive:false,isPaused:false,isQueue:false,isMockElection:false,activeGrade:null,gradeSessions:Object.fromEntries([7,8,9,10,11,12].map(g=>[String(g),false])),configVersion:scope.configVersion+1,schedule:{...scope.schedule,voting:{...scope.schedule.voting,formallyClosed:true,closedAtMs:Date.parse(readTime)}},updatedBy:actor};
 const writes=[...fence(env,snapshot),{verify:firestoreDocName(env,LEGACY_MANIFEST_PATH),currentDocument:{exists:false}},{verify:firestoreDocName(env,root(electionId)),currentDocument:{exists:false}},create(env,`${root(electionId)}/preparation/original_scope`,{kind:'LEGACY_TEST_DATA',sourceElectionId:electionId,sourceVersion:scope._updateTime,rawFields:sourceFields,rawDigest:digest(rawScope.fields),approvedBy:actor,sourceReadTime:readTime}),create(env,`election_controls/${electionId}`,{electionId,schemaVersion:1,revision:0,mode:'CLOSED'}),buildSetWrite(env,'settings/electionStatus',scopeUpdate,{currentDocument:{updateTime:scope._updateTime}}),create(env,`admin_audit/legacy_prepare_${electionId}`,{action:'CLOSE_LEGACY_TEST_ELECTION',adminId:actor,electionId,sourceDigest,createdAtMs:Date.parse(readTime)})];
 return {writes:checkCommit(writes),summary};
}
export function buildLegacyBegin(env,snapshot,{electionId,sourceDigest,actor}={}){
 assertActor(actor);assertSnapshot(snapshot,electionId);
 const {entries,summary}=collectLegacyEntries(env,snapshot);
 if(sourceDigest!==summary.sourceDigest)fail('LEGACY_PREVIEW_CHANGED');
 const chunks=[];for(let i=0;i<entries.length;i+=CHUNK_SIZE)chunks.push(entries.slice(i,i+CHUNK_SIZE));
 const header={schemaVersion:1,kind:'LEGACY_TEST_DATA',sourceElectionId:electionId,status:'STAGING',scopeVersion:snapshot.scope._updateTime,controlVersion:snapshot.control._updateTime,sourceReadTime:snapshot.readTime,createdBy:actor,chunkCount:chunks.length,...summary};
 const writes=[electionScopeGuard(env,snapshot.scope),controlGuard(env,snapshot.scope,snapshot.control,{requiredMode:'CLOSED'}),...fence(env,snapshot),{verify:firestoreDocName(env,LEGACY_MANIFEST_PATH),currentDocument:{exists:false}},create(env,root(electionId),header),...chunks.map((entries,index)=>create(env,chunkPath(electionId,index),{sourceElectionId:electionId,index,entries,entryDigest:digest(entries),status:'PLANNED',normalized:false}))];
 return {writes:checkCommit(writes),summary,chunkCount:chunks.length};
}
function archiveCopy(env,id,e,raw){
 const actual=sourceEntry(env,e.collection,raw);
 if(stableStringify(actual)!==stableStringify(e))fail('LEGACY_SOURCE_CHANGED');
 return {schemaVersion:1,kind:'LEGACY_TEST_DATA',sourceElectionId:id,...e,rawFields:stableStringify(raw.fields)};
}
function verifyCopy(env,id,e,doc){
 if(!doc||doc._docId!==copyPath(id,e).split('/').pop()||doc.schemaVersion!==1||doc.kind!=='LEGACY_TEST_DATA'||doc.sourceElectionId!==id||typeof doc.rawFields!=='string')fail('LEGACY_COPY_INVALID');
 let fields;try{fields=JSON.parse(doc.rawFields);}catch{fail('LEGACY_COPY_INVALID');}
 const recreated=archiveCopy(env,id,e,{name:firestoreDocName(env,`${e.collection}/${e.id}`),updateTime:e.sourceVersion,fields});
 if(stableStringify(clean(doc))!==stableStringify(recreated))fail('LEGACY_COPY_INVALID');
}
export function buildLegacyStage(env,snapshot,header,chunk,rawSources){
 const id=header?.sourceElectionId;validateDraftContext(snapshot,header,id);validateChunk(chunk,header,chunk?.index);
 if(chunk.status==='STAGED')return {writes:[],alreadyStaged:true};
 if(!Array.isArray(rawSources)||rawSources.length!==chunk.entries.length)fail('LEGACY_SOURCE_CHANGED');
 const writes=[electionScopeGuard(env,snapshot.scope),controlGuard(env,snapshot.scope,snapshot.control,{requiredMode:'CLOSED'}),verify(env,root(id),header)];
 chunk.entries.forEach((e,i)=>{const data=archiveCopy(env,id,e,rawSources[i]);writes.push({verify:firestoreDocName(env,`${e.collection}/${e.id}`),currentDocument:{updateTime:e.sourceVersion}},create(env,copyPath(id,e),data));});
 writes.push(buildSetWrite(env,chunkPath(id,chunk.index),{status:'STAGED'},{currentDocument:{updateTime:chunk._updateTime}}));
 return {writes:checkCommit(writes),alreadyStaged:false};
}
function manifestPayload(header,actor,readTime){return {schemaVersion:1,kind:'LEGACY_TEST_DATA',status:'FINALIZED',sourceElectionId:header.sourceElectionId,approvedBy:actor,finalizedReadTime:readTime,verificationCertified:false,chunkCount:header.chunkCount,...summaryOf(header)};}
export function validateLegacyManifest(manifest){
 if(!manifest||manifest._docId!=='legacyTestArchive'||!version(manifest._updateTime)||manifest.schemaVersion!==1||manifest.kind!=='LEGACY_TEST_DATA'||manifest.status!=='FINALIZED'||manifest.verificationCertified!==false||!validElectionId(manifest.sourceElectionId)||!validSummary(manifest)||!version(manifest.finalizedReadTime)||!Number.isSafeInteger(manifest.chunkCount)||manifest.chunkCount!==Math.ceil(manifest.entryCount/CHUNK_SIZE))fail('LEGACY_MANIFEST_INVALID');
 const {manifestDigest,...payload}=clean(manifest);if(!hex(manifestDigest)||digest(payload)!==manifestDigest)fail('LEGACY_MANIFEST_INVALID');
 return manifest;
}
export function buildLegacyFinalize(env,snapshot,header,chunks,copies,{sourceDigest,actor}={}){
 assertActor(actor);const id=header?.sourceElectionId;validateDraftContext(snapshot,header,id);assertSnapshot(snapshot,id);
 const current=collectLegacyEntries(env,snapshot);
 if(sourceDigest!==header.sourceDigest||!sameSummary(current.summary,header))fail('LEGACY_SOURCE_CHANGED');
 if(!Array.isArray(chunks)||chunks.length!==header.chunkCount||!Array.isArray(copies)||copies.length!==header.entryCount)fail('LEGACY_ARCHIVE_INCOMPLETE');
 const ordered=[...chunks].sort((a,b)=>a.index-b.index),entries=[];
 for(let i=0;i<ordered.length;i++){validateChunk(ordered[i],header,i);if(ordered[i].status!=='STAGED')fail('LEGACY_ARCHIVE_INCOMPLETE');entries.push(...ordered[i].entries);}
 if(!sameSummary(summarize(entries),header))fail('LEGACY_ARCHIVE_INCOMPLETE');
 const byId=new Map(copies.map(d=>[d._docId,d]));if(byId.size!==copies.length)fail('LEGACY_ARCHIVE_INCOMPLETE');
 for(const e of entries)verifyCopy(env,id,e,byId.get(copyPath(id,e).split('/').pop()));
 const payload=manifestPayload(header,actor,snapshot.readTime);
 const manifest={...payload,manifestDigest:digest(payload)};
 const writes=buildAdministrativeCommit(env,snapshot.scope,snapshot.control,[...fence(env,snapshot),...ordered.map(c=>verify(env,chunkPath(id,c.index),c)),buildSetWrite(env,root(id),{status:'FINALIZED',manifestDigest:manifest.manifestDigest},{currentDocument:{updateTime:header._updateTime}}),create(env,LEGACY_MANIFEST_PATH,manifest),create(env,`admin_audit/legacy_finalize_${id}`,{action:'FINALIZE_LEGACY_TEST_ARCHIVE',adminId:actor,electionId:id,sourceDigest,createdAtMs:Date.parse(snapshot.readTime)})]);
 return {writes:checkCommit(writes),manifest};
}
// Legacy ballots remain in votes. Exclude the entire reviewed set only if it still
// matches the finalized manifest. New/changed/deleted records invalidate exclusion.
// Never use it to certify the source test election itself.
export function applyLegacyArchive({electionId,records,heads,legacyArchive},{forBaseline=false}={}){
 if(legacyArchive==null)return {records,archivedLegacyBallots:0};
 validateLegacyManifest(legacyArchive);
 if(!validElectionId(electionId)||!Array.isArray(records)||!Array.isArray(heads))fail('LEGACY_SNAPSHOT_INCOMPLETE');
 if(electionId===legacyArchive.sourceElectionId&&!forBaseline)return {records,archivedLegacyBallots:0};
 const ballots=records.filter(isLegacyBallot),legacyHeads=heads.filter(isLegacyHead);
 if(ballots.length!==legacyArchive.ballotCount||legacyHeads.length!==legacyArchive.headCount||setDigest('votes',ballots)!==legacyArchive.ballotSetDigest||setDigest('_meta',legacyHeads)!==legacyArchive.headSetDigest)fail('LEGACY_ARCHIVE_SOURCE_CHANGED');
 return {records:records.filter(r=>!isLegacyBallot(r)),archivedLegacyBallots:ballots.length};
}
export function legacyManifestGuard(env,manifest){return manifest==null?{verify:firestoreDocName(env,LEGACY_MANIFEST_PATH),currentDocument:{exists:false}}:(validateLegacyManifest(manifest),verify(env,LEGACY_MANIFEST_PATH,manifest));}
// Separate explicit operation: normalize only the old *operational* voter flags
// after the complete raw voter record has been archived. No ballot/head deletion.
export function buildLegacyNormalize(env,snapshot,header,manifest,chunk,rawVoters,copies,{actor}={}){
 assertActor(actor);const id=header?.sourceElectionId;validateClosed(snapshot,id);validateHeader(header,id,{finalized:true});validateLegacyManifest(manifest);
 if(manifest.sourceElectionId!==id||manifest.manifestDigest!==header.manifestDigest||!sameSummary(header,manifest))fail('LEGACY_MANIFEST_INVALID');
 validateChunk(chunk,header,chunk?.index);if(chunk.status!=='STAGED')fail('LEGACY_ARCHIVE_INCOMPLETE');
 if(chunk.normalized===true)return {writes:[],alreadyNormalized:true,count:0};
 const voters=chunk.entries.filter(e=>e.collection==='voters');
 if(!Array.isArray(rawVoters)||rawVoters.length!==voters.length||!Array.isArray(copies)||copies.length!==voters.length)fail('LEGACY_ARCHIVE_INCOMPLETE');
 const writes=[legacyManifestGuard(env,manifest),verify(env,root(id),header)];
 for(let i=0;i<voters.length;i++){const e=voters[i];verifyCopy(env,id,e,copies[i]);archiveCopy(env,id,e,rawVoters[i]);writes.push(verify(env,copyPath(id,e),copies[i]),buildSetWrite(env,`voters/${e.id}`,{hasVoted:false},{merge:true,currentDocument:{updateTime:e.sourceVersion},deleteFields:VOTE_FIELDS}));}
 writes.push(buildSetWrite(env,chunkPath(id,chunk.index),{normalized:true,normalizedBy:actor},{currentDocument:{updateTime:chunk._updateTime}}));
 return {writes:checkCommit(buildAdministrativeCommit(env,snapshot.scope,snapshot.control,writes)),alreadyNormalized:false,count:voters.length};
}
async function loadContext(env,id,{allowMissingControl=false}={}){const {document:scope,readTime}=await firestoreSnapshotAnchor(env,'settings/electionStatus');if(scope?.electionId!==id)fail('LEGACY_ELECTION_CHANGED');const control=await firestoreGet(env,`election_controls/${id}`,{readTime});const snapshot={scope,control,readTime};if(!(allowMissingControl&&control===null))validateClosed(snapshot,id);return snapshot;}
async function loadSources(env,snapshot){const opts={readTime:snapshot.readTime,raw:true};const [rawVotes,rawVoters,rawMeta]=await Promise.all([firestoreList(env,'votes',300,opts),firestoreList(env,'voters',300,opts),firestoreList(env,'_meta',300,opts)]);return {...snapshot,rawVotes,rawVoters,rawMeta,snapshotComplete:true};}
function publicSummary(header){return {...summaryOf(header),chunkCount:header.chunkCount,status:header.status,sourceElectionId:header.sourceElectionId};}
export async function runLegacyArchiveAction(env,body,actor){
 assertActor(actor);const id=body?.electionId,action=body?.action;
 if(!validElectionId(id)||!['preview','prepare','begin','stage','status','finalize','normalize-voters'].includes(action))fail('LEGACY_REQUEST_INVALID',400);
 if(action!=='preview'&&action!=='status'&&body.confirmation!==(action==='normalize-voters'?LEGACY_NORMALIZE_CONFIRM:action==='prepare'?LEGACY_PREPARE_CONFIRM:LEGACY_ARCHIVE_CONFIRM))fail('LEGACY_CONFIRMATION_REQUIRED',400);
 const ctx=await loadContext(env,id,{allowMissingControl:action==='preview'||action==='prepare'}),opts={readTime:ctx.readTime};
 const [header,manifest]=await Promise.all([firestoreGet(env,root(id),opts),firestoreGet(env,LEGACY_MANIFEST_PATH,opts)]);
 if(action==='preview'){const snapshot=await loadSources(env,ctx);const preparationRequired=ctx.control===null;const {summary}=preparationRequired?inspectPreparation(env,snapshot,id):collectLegacyEntries(env,snapshot);return {...summary,chunkCount:Math.ceil(summary.entryCount/CHUNK_SIZE),sourceElectionId:id,scopeVersion:ctx.scope._updateTime,status:preparationRequired?'PREPARATION_REQUIRED':'PREVIEW',archiveExists:header!==null,manifestExists:manifest!==null};}
 if(action==='prepare'){if(header!==null||manifest!==null)fail('LEGACY_ARCHIVE_EXISTS');const [snapshot,rawScope]=await Promise.all([loadSources(env,ctx),firestoreGet(env,'settings/electionStatus',{...opts,raw:true})]);const plan=buildLegacyPrepare(env,snapshot,rawScope,{electionId:id,sourceDigest:body.sourceDigest,scopeVersion:body.scopeVersion,actor});await firestoreCommit(env,plan.writes);return {status:'PREPARED',sourceElectionId:id,...plan.summary};}
 if(action==='begin'){if(header!==null||manifest!==null)fail('LEGACY_ARCHIVE_EXISTS');const plan=buildLegacyBegin(env,await loadSources(env,ctx),{electionId:id,sourceDigest:body.sourceDigest,actor});await firestoreCommit(env,plan.writes);return {...plan.summary,chunkCount:plan.chunkCount,status:'STAGING'};}
 if(action==='status'){if(header===null)fail('LEGACY_ARCHIVE_NOT_FOUND',404);validateHeader(header,id,{finalized:header.status==='FINALIZED'});const chunks=await firestoreList(env,`${root(id)}/chunks`,300,opts);return {...publicSummary(header),chunks:chunks.map(c=>({index:c.index,status:c.status,normalized:c.normalized===true,voters:Array.isArray(c.entries)?c.entries.filter(e=>e.collection==='voters').length:null})).sort((a,b)=>a.index-b.index)};}
 if(action==='finalize'){if(manifest!==null)fail('LEGACY_ARCHIVE_EXISTS');const [snapshot,chunks,copies]=await Promise.all([loadSources(env,ctx),firestoreList(env,`${root(id)}/chunks`,300,opts),firestoreList(env,`${root(id)}/records`,300,opts)]);const plan=buildLegacyFinalize(env,snapshot,header,chunks,copies,{sourceDigest:body.sourceDigest,actor});await firestoreCommit(env,plan.writes);return publicSummary(plan.manifest);}
 if(!Number.isInteger(body.chunkIndex)||body.chunkIndex<0||body.chunkIndex>=MAX_CHUNKS)fail('LEGACY_CHUNK_INVALID',400);
 validateHeader(header,id,{finalized:action==='normalize-voters'});const chunk=validateChunk(await firestoreGet(env,chunkPath(id,body.chunkIndex),opts),header,body.chunkIndex);
 if(action==='stage'){if(manifest!==null)fail('LEGACY_ARCHIVE_EXISTS');const raw=chunk.status==='STAGED'?[]:await Promise.all(chunk.entries.map(e=>firestoreGet(env,`${e.collection}/${e.id}`,{...opts,raw:true})));const plan=buildLegacyStage(env,ctx,header,chunk,raw);await firestoreCommit(env,plan.writes);return {status:'STAGED',chunkIndex:chunk.index,alreadyStaged:plan.alreadyStaged};}
 const voters=chunk.entries.filter(e=>e.collection==='voters');const [raw,copies]=chunk.normalized===true?[[],[]]:await Promise.all([Promise.all(voters.map(e=>firestoreGet(env,`voters/${e.id}`,{...opts,raw:true}))),Promise.all(voters.map(e=>firestoreGet(env,copyPath(id,e),opts)))]);const plan=buildLegacyNormalize(env,ctx,header,manifest,chunk,raw,copies,{actor});await firestoreCommit(env,plan.writes);return {status:'NORMALIZED',chunkIndex:chunk.index,normalizedVoters:plan.count,alreadyNormalized:plan.alreadyNormalized};
}
