import {applyLegacyArchive,legacyManifestGuard} from './legacy-test-archive.js';
// Result writes are atomic, bound to a complete readTime snapshot and every mutation fence.
// Firestore is authoritative; never mirror a mutable public result to R2 from this path.
import crypto from 'node:crypto';
import { stableStringify } from './crypto.js';
import { validElectionId } from './election-scope.js';
import { validateControl } from './election-control.js';
import { buildResultFence, chainShardIds, chainSlotsFromSnapshot } from './chain-guards.js';
import { candidateArchivePath } from './candidate-snapshot.js';
import { assessResultOperation } from './result-safety.js';
import { reconstructTally } from './independent-tally.js';
import { participation } from './participation.js';
import { loadReconciliationSnapshot } from './reconciliation.js';
import { buildSetWrite, firestoreDocName, firestoreCommit, firestoreGet, firestoreSnapshotAnchor } from './firebase.js';

const CONFIRM = {retally:'RE-TALLY RESULTS', publish:'PUBLISH RESULTS'};
const hex = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
const digest = value => crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
const validVersion = x => typeof x==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(x) && Number.isFinite(Date.parse(x));
const errors = {
 RESULT_CONFIRMATION_REQUIRED:'Confirm the operation and current election ID.',
 RESULT_ELECTION_CHANGED:'Election identity changed. Refresh and verify again.',
 RESULT_ELECTION_NOT_CLOSED:'Close official voting before repairing or publishing results.',
 RESULT_EVIDENCE_INSUFFICIENT:'Underlying election evidence requires reconciliation.',
 RESULT_ROSTER_INCOMPLETE:'The complete registered voter roster could not be verified.',
 RESULT_AGGREGATE_REPAIR_REQUIRED:'The internal aggregate must match the reconstructed results. Run re-tally first.',
 RESULT_VERSION_UNAVAILABLE:'A required result document version is unavailable.',
 RESULT_SNAPSHOT_CONFLICT:'Election evidence changed. Run the operation again after reviewing the changes.',
 RESULT_PUBLICATION_INVALID:'The existing publication cannot be validated. Review it before replacing results.',
 RESULT_FENCE_INCOMPLETE:'Result mutation coverage is incomplete.',
};
export class ResultOperationError extends Error {
 constructor(code,status=409){super(errors[code]||'Result operation rejected.');this.code=code;this.httpStatus=status;}
}
const fail=(code,status)=>{throw new ResultOperationError(code,status);};
export function validateResultRequest(operation,body,actor){
 if(!Object.hasOwn(CONFIRM,operation)||body?.confirmation!==CONFIRM[operation]||!validElectionId(body?.electionId))fail('RESULT_CONFIRMATION_REQUIRED',400);
 if(typeof actor!=='string'||!actor||actor.length>256)fail('RESULT_CONFIRMATION_REQUIRED',403);
}
// CLOSED must be the persisted authoritative control state, not a UI/RTDB flag.
// Require explicitly stopped official voting and either formal closure or elapsed schedule.
export function isResultClosed(scope,control,readTime){
 try{validateControl(control,scope?.electionId);}catch{return false;}
 if(control.mode!=='CLOSED'||scope.isLive!==false||scope.isMockElection!==false||!validVersion(readTime))return false;
 const schedule=scope.schedule?.voting;
 return schedule?.formallyClosed===true || (Number.isFinite(schedule?.opensAtMs)&&Number.isFinite(schedule?.closesAtMs)&&schedule.closesAtMs>schedule.opensAtMs&&Date.parse(readTime)>=schedule.closesAtMs);
}
function precondition(doc){if(doc===null)return {exists:false};if(!validVersion(doc?._updateTime))fail('RESULT_VERSION_UNAVAILABLE');return {updateTime:doc._updateTime};}
function verify(env,path,doc){return {verify:firestoreDocName(env,path),currentDocument:precondition(doc)};}
const publicPath=id=>`published_results/${id}`;
const versionPath=(id,version)=>`published_result_versions/${id}_${version}`;
function canonicalResults(snapshot){
 if(snapshot.fullRosterComplete!==true||!Array.isArray(snapshot.voters))fail('RESULT_ROSTER_INCOMPLETE');
 const tally=reconstructTally({...snapshot,...applyLegacyArchive(snapshot)});
 if(tally.status!=='RECONSTRUCTED')fail('RESULT_EVIDENCE_INSUFFICIENT');
 const grades={},ids=new Set();let total=0,voted=0;
 for(const v of snapshot.voters){
  const grade=String(v?.grade);
  if(typeof v?._docId!=='string'||!v._docId||ids.has(v._docId)||!(/^(?:[7-9]|1[0-2])$/).test(grade)||typeof v.hasVoted!=='boolean')fail('RESULT_ROSTER_INCOMPLETE');
  ids.add(v._docId);
  const state=participation(v,snapshot.electionId);
  if(state==='UNCLASSIFIED'||state==='MISSING')fail('RESULT_ROSTER_INCOMPLETE');
  const g=grades[grade]??={total:0,voted:0,missed:0};g.total++;total++;
  if(state==='VOTED'){g.voted++;voted++;}
  else if(state==='PENDING'&&v.isMissed===true&&v.missedElectionId===snapshot.electionId)g.missed++;
 }
 if(voted!==tally.countedBallots)fail('RESULT_EVIDENCE_INSUFFICIENT');
 const leaderboard=Object.fromEntries(Object.entries(tally.leaderboard).map(([position,rows])=>{
  const catalog=new Map(snapshot.candidateSnapshot.payload[position].map(c=>[String(c.id),c]));
  return [position,rows.map(row=>{
   const c=catalog.get(row.id);
   // Only intended display metadata. No arbitrary catalog fields, images or voter/receipt data.
   return {id:row.id,name:typeof c.name==='string'?c.name:'',party:typeof c.party==='string'?c.party:'',...(hex(c.hash)?{hash:c.hash}:{}),votes:row.votes,breakdown:row.breakdown};
  }).sort((a,b)=>b.votes-a.votes||(a.id<b.id?-1:a.id>b.id?1:0))];
 }));
 return {electionId:snapshot.electionId,candidateVersion:snapshot.candidateSnapshot.candidateVersion,stats:{total,voted,percentage:total?((voted/total)*100).toFixed(1):'0.0',grades},leaderboard};
}
const resultFields=d=>({electionId:d?.electionId,candidateVersion:d?.candidateVersion,stats:d?.stats,leaderboard:d?.leaderboard});
const bindingFields=d=>({electionId:d.electionId,scopeVersion:d.scopeVersion,controlVersion:d.controlVersion,controlRevision:d.controlRevision,evidenceId:d.evidenceId,resultDigest:d.resultDigest});
function matchesCanonical(doc,payload){return !!doc&&stableStringify(resultFields(doc))===stableStringify(payload);}
function publicationValid(doc){
 try{return doc?.schemaVersion===1&&validElectionId(doc.electionId)&&validVersion(doc.scopeVersion)&&validVersion(doc.controlVersion)&&Number.isSafeInteger(doc.controlRevision)&&doc.controlRevision>=0&&validVersion(doc.snapshotReadTime)&&Number.isFinite(doc.publishedAtMs)&&hex(doc.evidenceId)&&hex(doc.resultDigest)&&hex(doc.publicationVersion)&&!!doc.stats&&!!doc.leaderboard&&doc.resultDigest===digest(resultFields(doc))&&doc.publicationVersion===digest(bindingFields(doc));}catch{return false;}
}
export function buildResultPlan(env,snapshot,{operation,body,actor,nowMs=Date.now(),auditId=crypto.randomUUID()}={}){
 validateResultRequest(operation,body,actor);
 if(body.electionId!==snapshot.electionId||snapshot.scope?.electionId!==snapshot.electionId)fail('RESULT_ELECTION_CHANGED');
 if(!isResultClosed(snapshot.scope,snapshot.control,snapshot.readTime))fail('RESULT_ELECTION_NOT_CLOSED');
 if(snapshot.snapshotComplete!==true||snapshot.fullRosterComplete!==true)fail('RESULT_ROSTER_INCOMPLETE');
 const assessment=assessResultOperation(snapshot,'retally');
 if(!assessment.evidenceEligible)fail('RESULT_EVIDENCE_INSUFFICIENT');
 const payload=canonicalResults(snapshot);
 // Re-check against reconstructed data, including roster-derived metadata not compared by the tally engine.
 if(operation==='publish'&&(assessment.status!=='MATCH'||!matchesCanonical(snapshot.aggregate,payload)))fail('RESULT_AGGREGATE_REPAIR_REQUIRED');
 // Reconstruct slots from the complete snapshot; never trust an independently supplied or omitted map.
 const slots=chainSlotsFromSnapshot(snapshot.electionId,snapshot.heads,{snapshotComplete:true});
 const guards=[...buildResultFence(env,snapshot.scope,snapshot.control,slots),...(snapshot.legacyArchive?[legacyManifestGuard(env,snapshot.legacyArchive)]:[]),verify(env,'app_config/candidates_static',snapshot.candidateSnapshot),verify(env,candidateArchivePath(snapshot.electionId,payload.candidateVersion),snapshot.candidateArchive)];
 const evidenceId=digest({scope:snapshot.scope._updateTime,control:snapshot.control._updateTime,legacyArchive:snapshot.legacyArchive?._updateTime??null,catalog:snapshot.candidateSnapshot._updateTime,archive:snapshot.candidateArchive._updateTime,heads:chainShardIds(snapshot.electionId).map(id=>slots.get(id)?._updateTime??null)});
 if(!Number.isFinite(nowMs)||typeof auditId!=='string'||!(/^[A-Za-z0-9_-]{1,128}$/).test(auditId))throw new TypeError('Invalid result audit metadata');
 const audit=(action,extra={})=>buildSetWrite(env,`admin_audit/result_${auditId}`,{action,adminId:actor,electionId:snapshot.electionId,createdAtMs:nowMs,snapshotReadTime:snapshot.readTime,evidenceId,...extra},{merge:false,currentDocument:{exists:false}});
 if(operation==='retally'){
  const alreadyApplied=matchesCanonical(snapshot.aggregate,payload)&&snapshot.aggregate?.evidenceId===evidenceId;
  const writes=alreadyApplied?[...guards,verify(env,'aggregates/dashboard',snapshot.aggregate)]:[...guards,buildSetWrite(env,'aggregates/dashboard',{...payload,evidenceId,updatedAtMs:nowMs,verifiedAt:snapshot.readTime},{merge:false,currentDocument:precondition(snapshot.aggregate)}),audit('RETALLY_VOTES')];
  return {writes,response:{success:true,applied:!alreadyApplied,alreadyApplied,publication:false,electionId:snapshot.electionId,snapshotReadTime:snapshot.readTime,message:alreadyApplied?'Internal results already match verified evidence.':'Internal results repaired. Public results were not changed.'}};
 }
 const current=snapshot.publication;
 if(current!==null){
  const oldArchive=snapshot.publicationArchive;
  if(!publicationValid(current)||current.electionId!==snapshot.electionId||!publicationValid(oldArchive)||stableStringify(bindingFields(current))!==stableStringify(bindingFields(oldArchive))||current.publicationVersion!==oldArchive.publicationVersion||current.publishedAtMs!==oldArchive.publishedAtMs||current.snapshotReadTime!==oldArchive.snapshotReadTime)fail('RESULT_PUBLICATION_INVALID');
  guards.push(verify(env,versionPath(snapshot.electionId,current.publicationVersion),oldArchive));
 }
 const binding={electionId:snapshot.electionId,scopeVersion:snapshot.scope._updateTime,controlVersion:snapshot.control._updateTime,controlRevision:snapshot.control.revision,evidenceId,resultDigest:digest(payload)};
 const publicationVersion=digest(binding),alreadyPublished=current?.publicationVersion===publicationVersion;
 const aggregateGuard=verify(env,'aggregates/dashboard',snapshot.aggregate);
 const published={...payload,...binding,publicationVersion,schemaVersion:1,snapshotReadTime:snapshot.readTime,publishedAtMs:nowMs};
 const writes=alreadyPublished?[...guards,aggregateGuard,verify(env,publicPath(snapshot.electionId),current)]:[...guards,aggregateGuard,buildSetWrite(env,versionPath(snapshot.electionId,publicationVersion),published,{merge:false,currentDocument:{exists:false}}),buildSetWrite(env,publicPath(snapshot.electionId),published,{merge:false,currentDocument:precondition(current)}),audit('PUBLISH_RESULTS',{publicationVersion})];
 if(writes.length>400)fail('RESULT_FENCE_INCOMPLETE');
 return {writes,response:{success:true,applied:!alreadyPublished,alreadyPublished,publication:true,electionId:snapshot.electionId,publicationVersion,snapshotReadTime:snapshot.readTime,mirrorStatus:'NOT_USED',message:alreadyPublished?'This verified result version is already published.':'Verified results published.'}};
}
export async function executeResultOperation(env,{operation,body,actor},deps={}){
 validateResultRequest(operation,body,actor);
 const snapshot=await (deps.loadSnapshot||loadReconciliationSnapshot)(env,{includeFence:true,includeResultData:true});
 const plan=buildResultPlan(env,snapshot,{operation,body,actor});
 try{await (deps.commit||firestoreCommit)(env,plan.writes);}catch(err){if(['FAILED_PRECONDITION','ALREADY_EXISTS','ABORTED','NOT_FOUND'].includes(err?.status))fail('RESULT_SNAPSHOT_CONFLICT');throw err;}
 return plan.response;
}
export function selectPublishedResults({scope,control,readTime,publication}){
 const electionId=validElectionId(scope?.electionId)?scope.electionId:null;
 const isLive=control?.mode==='OPEN'&&scope?.isLive===true;
 const closed=isResultClosed(scope,control,readTime);
 const base={electionId,isLive,resultsHidden:true,resultsAvailable:false,scopeVerified:false,stats:{},leaderboard:{},lastUpdated:null,publicationState:closed?'UNPUBLISHED':'NOT_CLOSED'};
 if(!closed||!publication)return base;
 if(!publicationValid(publication)||publication.electionId!==electionId||publication.scopeVersion!==scope._updateTime||publication.controlVersion!==control._updateTime||publication.controlRevision!==control.revision)return {...base,publicationState:'STALE'};
 return {...base,resultsHidden:false,resultsAvailable:true,scopeVerified:true,stats:publication.stats,leaderboard:publication.leaderboard,lastUpdated:new Date(publication.publishedAtMs).toISOString(),publicationVersion:publication.publicationVersion,publicationState:'PUBLISHED'};
}
export async function loadPublicResults(env){
 const {document:scope,readTime}=await firestoreSnapshotAnchor(env,'settings/electionStatus',{allowMissing:true});
 if(!validElectionId(scope?.electionId))return selectPublishedResults({scope,readTime});
 const control=await firestoreGet(env,`election_controls/${scope.electionId}`,{readTime});
 const publication=isResultClosed(scope,control,readTime)?await firestoreGet(env,publicPath(scope.electionId),{readTime}):null;
 return selectPublishedResults({scope,control,readTime,publication});
}
