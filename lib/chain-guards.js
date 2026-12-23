// Build Firestore preconditions from an explicitly complete, consistent head snapshot.
import {validElectionId,electionScopeGuard} from './election-scope.js';
import {firestoreDocName} from './firebase.js';
import {controlGuard} from './election-control.js';
export function chainShardIds(id) {
 if(!validElectionId(id)) throw new Error('INVALID_ELECTION_ID');
 return Array.from({length:64},(_,i)=>`chain_${id}_shard_${String(i).padStart(2,'0')}`);
}
export function validateChainHead(id,shard,head){
 if(!chainShardIds(id).includes(shard))throw new Error('INVALID_CHAIN_SHARD');
 if(head===null)return null;
 if(!head||head._docId!==shard||head.electionId!==id||!Number.isSafeInteger(head.count)||head.count<1||!/^[a-f0-9]{64}$/.test(head.hash||'')||typeof head._updateTime!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(head._updateTime)||!Number.isFinite(Date.parse(head._updateTime)))throw new Error('INVALID_CHAIN_HEAD');
 return head;
}
export function chainHeadPrecondition(id,shard,head){
 validateChainHead(id,shard,head);
 return head===null?{exists:false}:{updateTime:head._updateTime};
}
// Caller must supply one explicit slot for every shard from the same readTime.
// Null is an observed nonexistence, never an omitted or failed read.
export function buildChainGuards(env,id,slots){
 const ids=chainShardIds(id);
 if(!(slots instanceof Map)||slots.size!==ids.length||ids.some(k=>!slots.has(k)))throw new Error('INCOMPLETE_CHAIN_SNAPSHOT');
 return ids.map(shard=>({verify:firestoreDocName(env,`_meta/${shard}`),currentDocument:chainHeadPrecondition(id,shard,slots.get(shard))}));
}
export function buildResultFence(env,scope,control,slots){
 return [electionScopeGuard(env,scope),controlGuard(env,scope,control,{requiredMode:'CLOSED'}),...buildChainGuards(env,scope.electionId,slots)];
}

// Convert a fully paginated same-readTime _meta listing into explicit slots.
export function chainSlotsFromSnapshot(id,heads,{snapshotComplete=false}={}){
 if(snapshotComplete!==true||!Array.isArray(heads))throw new Error('INCOMPLETE_CHAIN_SNAPSHOT');
 const slots=new Map(chainShardIds(id).map(k=>[k,null]));
 for(const h of heads){
  if(!h||typeof h._docId!=='string')throw new Error('INVALID_CHAIN_HEAD');
  if(!slots.has(h?._docId)){if(h?.electionId===id||String(h?._docId||'').startsWith(`chain_${id}_`))throw new Error('INVALID_CHAIN_SHARD');continue;}
  if(slots.get(h._docId)!==null)throw new Error('DUPLICATE_CHAIN_HEAD');
  slots.set(h._docId,validateChainHead(id,h._docId,h));
 }
 return slots;
}
