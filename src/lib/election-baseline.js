import { annualMockRecords } from "./annual-mock.js";
// Explicit, non-destructive rotation. No legacy evidence is automatically assigned or excluded.
import crypto from 'node:crypto';
import {validElectionId} from './election-scope.js';
import {validateControl} from './election-control.js';
import {chainSlotsFromSnapshot,buildResultFence,chainShardIds,buildChainGuards} from './chain-guards.js';
import {firestoreSnapshotAnchor,firestoreGet,firestoreList,firestoreDocName,buildSetWrite,firestoreCommit} from './firebase.js';
import {versionKey} from './versioned-projection.js';
import {participation} from './participation.js';
import {applyLegacyArchive,legacyManifestGuard,LEGACY_MANIFEST_PATH} from './legacy-test-archive.js';

export class BaselineError extends Error {
 constructor(code,details={},httpStatus=409){super(code);this.code=code;this.details=details;this.httpStatus=httpStatus;}
}
const fail=(code,details,status)=>{throw new BaselineError(code,details,status);};
const version=(d)=>{if(!d?._updateTime)fail('BASELINE_VERSION_UNAVAILABLE');versionKey(d._updateTime);return {updateTime:d._updateTime};};
const precondition=d=>d===null?{exists:false}:version(d);
const verify=(env,path,d)=>({verify:firestoreDocName(env,path),currentDocument:precondition(d)});
const create=(env,path,data)=>buildSetWrite(env,path,data,{merge:false,currentDocument:{exists:false}});
const clean=d=>{if(d===null)return null;const {_docId,_updateTime,...rest}=d;return rest;};
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function newElectionId(){return Array.from({length:10},()=>alphabet[crypto.randomInt(alphabet.length)]).join('');}
export function inspectBaseline(snapshot){
 const {scope,control,records,voters,heads}=snapshot;
 if(snapshot.snapshotComplete!==true||!validElectionId(scope?.electionId)||!Array.isArray(records)||!Array.isArray(voters)||!Array.isArray(heads))fail('BASELINE_SNAPSHOT_INCOMPLETE');
 version(scope); versionKey(snapshot.readTime);
 // Report legacy evidence even if the old control was never initialized.
 const reviewed=applyLegacyArchive({electionId:scope.electionId,records,heads,legacyArchive:snapshot.legacyArchive},{forBaseline:true});
 const legacyBallots=reviewed.records.filter(r=>!validElectionId(r?.electionId)).length;
 const legacyVoters=voters.filter(v=>v?.hasVoted===true&&!validElectionId(v.votedElectionId)).length;
 const malformedVoters=voters.filter(v=>!v||typeof v.hasVoted!=='boolean'||typeof v._docId!=='string'||!v._docId).length;
 if(legacyBallots||legacyVoters||malformedVoters)fail('BASELINE_LEGACY_REVIEW_REQUIRED',{legacyBallots,legacyVoters,malformedVoters});
 validateControl(control,scope.electionId);
 if(control.mode!=='CLOSED'||scope.isLive!==false||scope.isMockElection!==false||scope.isQueue!==false)fail('BASELINE_PREVIOUS_ELECTION_NOT_CLOSED');
 const v=scope.schedule?.voting;
 if(v?.formallyClosed!==true&&!(Number.isFinite(v?.closesAtMs)&&Number.isFinite(v?.opensAtMs)&&v.closesAtMs>v.opensAtMs&&Date.parse(snapshot.readTime)>=v.closesAtMs))fail('BASELINE_PREVIOUS_ELECTION_NOT_CLOSED');
 const slots=chainSlotsFromSnapshot(scope.electionId,heads,{snapshotComplete:true});
 const ids=new Set();
 const grades={};
 for(const voter of voters){
  const grade=String(voter.grade);
  if(ids.has(voter._docId)||!(/^(?:[7-9]|1[0-2])$/).test(grade))fail('BASELINE_ROSTER_INVALID');
  ids.add(voter._docId);
  const g=grades[grade]??={total:0,voted:0,missed:0};g.total++;
 }
 return {slots,registered:voters.length,grades,previousBallots:records.filter(r=>r.electionId===scope.electionId).length};
}
export function buildBaselineCommit(env,snapshot,{electionId,confirmation,actor,nextId,operationId=crypto.randomUUID(),nowMs=Date.now()}={}){
 if(!validElectionId(electionId)||electionId!==snapshot.scope?.electionId||confirmation!=='START NEW ELECTION' || typeof actor!=='string'||!actor||actor.length>256)fail('BASELINE_CONFIRMATION_REQUIRED',{},400);
 if(!validElectionId(nextId)||nextId===electionId||!(/^[A-Za-z0-9_-]{1,128}$/).test(operationId)||!Number.isFinite(nowMs))fail('BASELINE_ID_INVALID');
 const {scope,control,records,voters,heads,aggregate,candidateSnapshot,institutionProfile}=snapshot;
 const summary=inspectBaseline(snapshot);
 // Reject collisions with historical data as well as current data, including voter-only evidence.
 if(records.some(r=>r.electionId===nextId)||voters.some(v=>v.votedElectionId===nextId||v.missedElectionId===nextId)||heads.some(h=>h.electionId===nextId||h._docId?.startsWith(`chain_${nextId}_`)))fail('BASELINE_ID_COLLISION');
 const nextScope={electionId:nextId,configVersion:1,timezone:'Asia/Manila',isLive:false,isPaused:false,isQueue:false,isMockElection:false,activeGrade:null,gradeSessions:Object.fromEntries([7,8,9,10,11,12].map(g=>[String(g),false])),votingTimeLimitMinutes:15,schedule:{timezone:'Asia/Manila',registration:{deadlineDate:null,deadlineTime:null,deadlineMs:null,overrideActive:false,overrideExpiresAtMs:null,overrideReason:null,overrideBy:null},voting:{date:null,opensAt:null,closesAt:null,opensAtMs:null,closesAtMs:null,formallyClosed:false,closedAtMs:null}},previousElectionId:electionId,createdAtMs:nowMs,updatedBy:actor};
 const nextAggregate={electionId:nextId,stats:{total:summary.registered,voted:0,percentage:'0.0',grades:summary.grades},leaderboard:{},updatedAtMs:nowMs};
 // Replace the old scope guard with a conditional scope update. All other guards remain read-only.
 const guards=buildResultFence(env,scope,control,summary.slots).slice(1);
 const absentSlots=new Map(chainShardIds(nextId).map(k=>[k,null]));
 const writes=[...guards,...(snapshot.legacyArchive?[legacyManifestGuard(env,snapshot.legacyArchive)]:[]),...buildChainGuards(env,nextId,absentSlots),verify(env,'app_config/candidates_static',candidateSnapshot),verify(env,`published_results/${nextId}`,null),verify(env,`election_baseline_archives/${nextId}`,null),
   create(env,`election_baseline_archives/${electionId}`,{electionId,nextElectionId:nextId,sourceReadTime:snapshot.readTime,closedAtMs:nowMs,previousScope:clean(scope),previousControl:clean(control),previousBallotCount:summary.previousBallots,verificationCertified:false}),
   create(env,`election_baseline_archives/${electionId}/snapshots/aggregate`,{present:aggregate!==null,data:clean(aggregate),sourceReadTime:snapshot.readTime}),
   create(env,`election_baseline_archives/${electionId}/snapshots/candidates`,{present:candidateSnapshot!==null,data:clean(candidateSnapshot),sourceReadTime:snapshot.readTime}),
   create(env,`election_baseline_archives/${electionId}/snapshots/institution`,{present:institutionProfile!==null,data:clean(institutionProfile),sourceReadTime:snapshot.readTime}),
   institutionProfile===null ? verify(env,'settings/institutionProfile',null) : buildSetWrite(env,'settings/institutionProfile',{setupWizard:null,mockRecords:annualMockRecords(institutionProfile)},{currentDocument:version(institutionProfile)}),
   create(env,`election_controls/${nextId}`,{electionId:nextId,schemaVersion:1,revision:0,mode:'SETUP'}),
   buildSetWrite(env,'settings/electionStatus',nextScope,{merge:false,currentDocument:version(scope)}),
   buildSetWrite(env,'aggregates/dashboard',nextAggregate,{merge:false,currentDocument:precondition(aggregate)}),
   create(env,`admin_audit/baseline_${operationId}`,{action:'START_NEW_ELECTION',adminId:actor,electionId:nextId,previousElectionId:electionId,createdAtMs:nowMs,sourceReadTime:snapshot.readTime})];
 if(writes.length>400)fail('ATOMIC_COMMIT_LIMIT');
 return {writes,nextId,registered:summary.registered,previousBallots:summary.previousBallots};
}
export async function loadBaselineSnapshot(env,expectedElectionId){
 const {document:scope,readTime}=await firestoreSnapshotAnchor(env,'settings/electionStatus');
 if(!validElectionId(scope?.electionId))fail('ELECTION_ID_UNAVAILABLE');
 if(expectedElectionId!==undefined&&scope.electionId!==expectedElectionId)fail('BASELINE_ELECTION_CHANGED');
 const opts={readTime};
 const [control,records,voters,meta,aggregate,candidateSnapshot,institutionProfile,legacyArchive]=await Promise.all([
  firestoreGet(env,`election_controls/${scope.electionId}`,opts),firestoreList(env,'votes',300,opts),firestoreList(env,'voters',300,opts),firestoreList(env,'_meta',300,opts),firestoreGet(env,'aggregates/dashboard',opts),firestoreGet(env,'app_config/candidates_static',opts),firestoreGet(env,'settings/institutionProfile',opts),firestoreGet(env,LEGACY_MANIFEST_PATH,opts)]);
 return {scope,control,records,voters,heads:meta.filter(h=>h._docId?.startsWith('chain_')),aggregate,candidateSnapshot,institutionProfile,legacyArchive,readTime,snapshotComplete:true};
}
export async function startElectionBaseline(env,body,actor){
 if(body?.confirmation!=='START NEW ELECTION'||!validElectionId(body?.electionId)||typeof actor!=='string'||!actor||actor.length>256)fail('BASELINE_CONFIRMATION_REQUIRED',{},400);
 const snapshot=await loadBaselineSnapshot(env,body.electionId);
 const plan=buildBaselineCommit(env,snapshot,{electionId:body.electionId,confirmation:body.confirmation,actor,nextId:newElectionId()});
 await firestoreCommit(env,plan.writes);
 return {electionId:plan.nextId,previousElectionId:body.electionId,registered:plan.registered,previousBallots:plan.previousBallots,mode:'SETUP'};
}
// Bind sessions and login authorization to the current election. No migration of historical flags.
export function scopedLoginVoter(voter,electionId){
 const state=participation(voter,electionId);
 if(state==='UNCLASSIFIED')fail('PARTICIPATION_UNCLASSIFIED');
 return {...voter,hasVoted:state==='VOTED',isMissed:voter?.isMissed===true&&voter.missedElectionId===electionId};
}
export function sessionMatchesElection(user,electionId){return validElectionId(electionId)&&user?.electionId===electionId;}
