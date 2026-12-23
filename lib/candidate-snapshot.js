import { buildAdministrativeCommit, readElectionControl, validateControl } from "./election-control.js";
// Internal catalog version binding. This is not an external trust anchor.
import crypto from 'node:crypto';
import { stableStringify } from './crypto.js';
import { validElectionId, requireElectionScope, electionScopeGuard } from './election-scope.js';
import { firestoreGet, firestoreCommit, buildSetWrite, firestoreDocName } from './firebase.js';
export const candidateVersion = (electionId,payload) => {
  if(!validElectionId(electionId)||!payload||typeof payload!=='object'||Array.isArray(payload)) throw new TypeError('Invalid candidate snapshot');
  return crypto.createHash('sha256').update(stableStringify({electionId,payload})).digest('hex');
};
export function isBoundCandidateSnapshot(snapshot,electionId){
  try{return snapshot?.electionId===electionId && snapshot.candidateVersion===candidateVersion(electionId,snapshot.payload);}catch{return false;}
}
export function candidateArchivePath(electionId,version){
  if(!validElectionId(electionId)||typeof version!=='string'||!/^[a-f0-9]{64}$/.test(version))throw new TypeError('Invalid catalog version');
  return `candidate_snapshots/${electionId}_${version}`;
}
export function candidatePointerGuard(env,snapshot){
  if(!snapshot?._updateTime)throw new Error('Candidate snapshot version unavailable');
  return {verify:firestoreDocName(env,'app_config/candidates_static'),currentDocument:{updateTime:snapshot._updateTime}};
}
// Persist the versioned catalog and current pointer atomically, preserving prior versions.
export async function publishBoundCandidateSnapshot(env,payload,lastUpdated,scope,control){
  scope=scope||await requireElectionScope(env);
  control=control||await readElectionControl(env,scope);
  validateControl(control,scope.electionId);
  if(control.mode!=="SETUP")throw new Error("CANDIDATE_SETUP_REQUIRED");
  const snapshot={electionId:scope.electionId,candidateVersion:candidateVersion(scope.electionId,payload),payload,lastUpdated};
  const path=candidateArchivePath(scope.electionId,snapshot.candidateVersion);
  const [existing,pointer]=await Promise.all([firestoreGet(env,path),firestoreGet(env,'app_config/candidates_static')]);
  if(existing && (!isBoundCandidateSnapshot(existing,scope.electionId)||existing.candidateVersion!==snapshot.candidateVersion||!existing._updateTime))throw new Error('Candidate archive mismatch');
  const writes=[electionScopeGuard(env,scope),existing?{verify:firestoreDocName(env,path),currentDocument:{updateTime:existing._updateTime}}:buildSetWrite(env,path,snapshot,{merge:false,currentDocument:{exists:false}})];
  if(pointer&&!pointer._updateTime)throw new Error('Candidate pointer version unavailable');
  writes.push(buildSetWrite(env,'app_config/candidates_static',snapshot,{merge:false,currentDocument:pointer?{updateTime:pointer._updateTime}:{exists:false}}));
  writes.push(buildSetWrite(env,'aggregates/dashboard',{aggregateCatalog:{electionId:scope.electionId,payload}}, {currentDocument:{exists:true}}));
  await firestoreCommit(env,buildAdministrativeCommit(env,scope,control,writes.slice(1)));
  return snapshot;
}
