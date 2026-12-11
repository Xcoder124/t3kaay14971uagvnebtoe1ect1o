// Coordination primitives only. No route is enabled by this module.
import { validElectionId, electionScopeGuard } from './election-scope.js';
import { firestoreGet, firestoreCommit, firestoreDocName, buildSetWrite } from './firebase.js';
const MODES = new Set(['SETUP','OPEN','PAUSED','CLOSED','MAINTENANCE']);
const TRANSITIONS = {SETUP:['SETUP','OPEN','CLOSED','MAINTENANCE'],OPEN:['OPEN','PAUSED','CLOSED','MAINTENANCE'],PAUSED:['PAUSED','OPEN','CLOSED','MAINTENANCE'],CLOSED:['CLOSED','MAINTENANCE'],MAINTENANCE:['MAINTENANCE','SETUP','CLOSED']};
function fail(code){throw new Error(code);}
function version(v){return typeof v==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(v) && Number.isFinite(Date.parse(v));}
function scopeId(scope){if(!validElectionId(scope?.electionId)||!version(scope._updateTime))fail('ELECTION_SCOPE_UNAVAILABLE');return scope.electionId;}
export function controlPath(id){if(!validElectionId(id))fail('INVALID_ELECTION_ID');return `election_controls/${id}`;}
export function validateControl(control,id){
 if(!control||control.electionId!==id||!validElectionId(id)||control._docId!==id||control.schemaVersion!==1||!Number.isSafeInteger(control.revision)||control.revision<0||!MODES.has(control.mode)||!version(control._updateTime))fail('ELECTION_CONTROL_UNAVAILABLE');
 return control;
}
export async function readElectionControl(env,scope,{readTime}={}){const id=scopeId(scope);return validateControl(await firestoreGet(env,controlPath(id),{readTime}),id);}
// Explicit bootstrap only; a caller must establish a safe maintenance/setup window.
export function buildControlInitialization(env,scope){const id=scopeId(scope);return [electionScopeGuard(env,scope),buildSetWrite(env,controlPath(id),{electionId:id,schemaVersion:1,revision:0,mode:'SETUP'},{merge:false,currentDocument:{exists:false}})];}
export function controlGuard(env,scope,control,{requiredMode}={}){const id=scopeId(scope);validateControl(control,id);if(requiredMode!==undefined&&(!MODES.has(requiredMode)||control.mode!==requiredMode))fail('ELECTION_CONTROL_MODE_MISMATCH');return {verify:firestoreDocName(env,controlPath(id)),currentDocument:{updateTime:control._updateTime}};}
// Read-only guards: ordinary ballot writers must include both in their existing atomic commit.
export function ballotControlGuards(env,scope,control){return [electionScopeGuard(env,scope),controlGuard(env,scope,control,{requiredMode:'OPEN'})];}
// Administrative mutations must be committed with this revision update, never separately.
// Lifecycle writes to settings/electionStatus are intentionally unsupported here: they need a dedicated guarded transition route.
export function buildAdministrativeCommit(env,scope,control,writes,{nextMode=control?.mode}={}){
 const id=scopeId(scope);validateControl(control,id);
 if(!MODES.has(nextMode)||!TRANSITIONS[control.mode].includes(nextMode))fail('ELECTION_CONTROL_TRANSITION_INVALID');
 if(control.revision===Number.MAX_SAFE_INTEGER)fail('ELECTION_CONTROL_REVISION_EXHAUSTED');
 if(!Array.isArray(writes)||writes.length>398)fail('ATOMIC_COMMIT_LIMIT');
 const prefix=firestoreDocName(env,'');const reserved=new Set([firestoreDocName(env,'settings/electionStatus'),firestoreDocName(env,controlPath(id))]);const seen=new Set();
 for(const w of writes){const targets=[w?.update?.name,w?.delete,w?.transform?.document,w?.verify].filter(x=>x!==undefined);if(targets.length!==1||typeof targets[0]!=='string'||!targets[0].startsWith(prefix)||targets[0].slice(prefix.length).split('/').length%2!==0||reserved.has(targets[0])||targets[0].startsWith(prefix+'election_controls/')||seen.has(targets[0]))fail('INVALID_ADMINISTRATIVE_WRITE');seen.add(targets[0]);}
 return [electionScopeGuard(env,scope),...writes,buildSetWrite(env,controlPath(id),{revision:control.revision+1,mode:nextMode},{currentDocument:{updateTime:control._updateTime}})];
}
export async function commitAdministrativeMutation(env,scope,control,writes,options){return firestoreCommit(env,buildAdministrativeCommit(env,scope,control,writes,options));}

// Lifecycle fields are committed in Firestore with the revision. RTDB is a projection.
export function lifecycleControlMode(control,nextConfig,lifecycle){
 if(control.mode==='MAINTENANCE')fail('ELECTION_MAINTENANCE_REQUIRED');
 const closed=nextConfig?.schedule?.voting?.formallyClosed===true||lifecycle?.state==='VOTING_CLOSED';
 if(control.mode==='CLOSED'){if(!closed||nextConfig?.operational?.isLive===true)fail('ELECTION_CONTROL_TRANSITION_INVALID');return 'CLOSED';}
 if(closed)return 'CLOSED';
 if(lifecycle?.canVoteNow===true&&nextConfig?.operational?.isMockElection!==true)return 'OPEN';
 return control.mode==='SETUP'?'SETUP':'PAUSED';
}
export function buildLifecycleCommit(env,scope,control,nextConfig,lifecycle,actor){
 const id=scopeId(scope);
 if(nextConfig?.electionId!==id||!Number.isSafeInteger(nextConfig.configVersion)||nextConfig.configVersion!==(scope.configVersion??1)+1||!nextConfig.operational||!nextConfig.schedule)fail('STALE_CONFIG');
 const op=nextConfig.operational;
 for(const k of ['isLive','isPaused','isQueue','isMockElection'])if(typeof op[k]!=='boolean')fail('INVALID_OPERATIONAL_STATE');
 const mode=lifecycleControlMode(control,nextConfig,lifecycle);
 const writes=buildAdministrativeCommit(env,scope,control,[buildSetWrite(env,'settings/config',{voterTimeoutMinutes:op.votingTimeLimitMinutes??15})],{nextMode:mode});
 writes[0]=buildSetWrite(env,'settings/electionStatus',{electionId:id,configVersion:nextConfig.configVersion,timezone:nextConfig.timezone||'Asia/Manila',isLive:op.isLive,isPaused:op.isPaused,isQueue:op.isQueue,isMockElection:op.isMockElection,activeGrade:op.activeGrade??null,gradeSessions:op.gradeSessions||{},votingTimeLimitMinutes:op.votingTimeLimitMinutes??15,schedule:nextConfig.schedule,updatedBy:actor||'admin'},{currentDocument:{updateTime:scope._updateTime}});
 return writes;
}
