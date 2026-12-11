// Coordination primitives only. No route is enabled by this module.
import { validElectionId, electionScopeGuard } from './election-scope.js';
import { firestoreGet, firestoreCommit, firestoreDocName, buildSetWrite } from './firebase.js';
const MODES = new Set(['SETUP','OPEN','CLOSED','MAINTENANCE']);
const TRANSITIONS = {SETUP:['SETUP','OPEN','MAINTENANCE'],OPEN:['OPEN','CLOSED','MAINTENANCE'],CLOSED:['CLOSED','MAINTENANCE'],MAINTENANCE:['MAINTENANCE','SETUP','CLOSED']};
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
