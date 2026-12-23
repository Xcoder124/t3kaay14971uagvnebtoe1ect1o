import { projectAggregate } from "./aggregate-sync.js";
import {applyLegacyArchive,LEGACY_MANIFEST_PATH} from './legacy-test-archive.js';
import {readElectionControl} from "./election-control.js";
import {chainSlotsFromSnapshot} from "./chain-guards.js";
import { isBoundCandidateSnapshot, candidateArchivePath } from "./candidate-snapshot.js";
import { firestoreSnapshotAnchor, firestoreGet, firestoreList, firestoreRunQuery } from './firebase.js';
import { validElectionId } from './election-scope.js';
import { reconstructTally, compareTally } from './independent-tally.js';
import { verifyChainCompleteness } from './chain-completeness.js';
import { participation } from './participation.js';

// Every database read uses the same server-issued readTime. Never fall back to live reads.
export async function loadChainSnapshot(env) {
  const {document:scope,readTime}=await firestoreSnapshotAnchor(env,"settings/electionStatus");
  if(!validElectionId(scope?.electionId)) throw new Error("ELECTION_ID_UNAVAILABLE");
  const [records,meta,legacyArchive]=await Promise.all([firestoreList(env,"votes",300,{readTime}),firestoreList(env,"_meta",300,{readTime}),firestoreGet(env,LEGACY_MANIFEST_PATH,{readTime})]);
  const heads=meta.filter(h=>typeof h._docId==="string"&&h._docId.startsWith("chain_"));
  const reviewed=applyLegacyArchive({electionId:scope.electionId,records,heads,legacyArchive});
  return {electionId:scope.electionId,readTime,...reviewed,heads,snapshotComplete:true};
}

export async function loadReconciliationSnapshot(env,{includeFence=false,includeResultData=false}={}) {
  const {document:scope,readTime}=await firestoreSnapshotAnchor(env,'settings/electionStatus');
  if (!validElectionId(scope?.electionId)) throw new Error('ELECTION_ID_UNAVAILABLE');
  const opts={readTime};
  const [records,heads,candidateSnapshot,aggregate,voters,legacyArchive]=await Promise.all([
    firestoreList(env,'votes',300,opts),
    firestoreList(env,'_meta',300,opts),
    firestoreGet(env,'app_config/candidates_static',opts),
    firestoreGet(env,'aggregates/dashboard',opts),
    includeResultData ? firestoreList(env,'voters',300,opts) : firestoreRunQuery(env,'voters',{where:[['hasVoted','==',true]],readTime}),
    firestoreGet(env,LEGACY_MANIFEST_PATH,opts)
  ]);
  const candidateArchive=isBoundCandidateSnapshot(candidateSnapshot,scope.electionId)
    ? await firestoreGet(env,candidateArchivePath(scope.electionId,candidateSnapshot.candidateVersion),opts):null;
  const result={candidateArchive,legacyArchive,electionId:scope.electionId,readTime,records,heads:heads.filter(h=>typeof h._docId==='string' && h._docId.startsWith('chain_')),candidateSnapshot,aggregate,voters,snapshotComplete:true};
  if(includeFence || includeResultData){result.scope=scope;result.control=await readElectionControl(env,scope,opts);result.chainSlots=chainSlotsFromSnapshot(scope.electionId,result.heads,{snapshotComplete:true});}
  if(includeResultData){
    result.publication=await firestoreGet(env,`published_results/${scope.electionId}`,opts);
    const version=result.publication?.publicationVersion;
    result.publicationArchive=typeof version==='string'&&/^[a-f0-9]{64}$/.test(version)?await firestoreGet(env,`published_result_versions/${scope.electionId}_${version}`,opts):null;
    result.fullRosterComplete=true;
  }
  return result;
}

export function reconcileSnapshot(input) {
  const {electionId,readTime,heads,candidateSnapshot,candidateArchive,aggregate,voters,snapshotComplete}=input;
  const {records,archivedLegacyBallots}=applyLegacyArchive(input);
  const chain=verifyChainCompleteness({electionId,records,heads,snapshotComplete});
  const tally=reconstructTally({electionId,records,candidateSnapshot});
  const comparison=compareTally(tally,projectAggregate(aggregate,candidateSnapshot));
  let votedVoters=0,historicalVoters=0,unclassifiedVoters=0;
  const grades=Object.create(null);
  for(const voter of voters) {
    const state=participation(voter,electionId);
    if(state==='VOTED'){votedVoters++; const g=String(voter.grade); grades[g]=(grades[g]||0)+1;}
    else if(state==='HISTORICAL')historicalVoters++;
    else if(state==='UNCLASSIFIED')unclassifiedVoters++;
  }
  const gradeCountsMatch=[...new Set([...Object.keys(grades),...Object.keys(tally.gradeTotals)])].every(g=>(grades[g]||0)===(tally.gradeTotals[g]||0));
  const aggregateVoted=Number.isSafeInteger(aggregate?.stats?.voted)?aggregate.stats.voted:null;
  const countsMatch=unclassifiedVoters===0 && tally.unclassifiedCount===0 && aggregate?.electionId===electionId && tally.activeBallots===votedVoters && tally.countedBallots===votedVoters && aggregateVoted===votedVoters && gradeCountsMatch;
  // Only internal version binding, not cryptographic proof of metadata or independent provenance.
  const candidateScopeBound=isBoundCandidateSnapshot(candidateSnapshot,electionId);
  const archiveBound=isBoundCandidateSnapshot(candidateArchive,electionId) && candidateArchive.candidateVersion===candidateSnapshot?.candidateVersion;
  const versionUnboundCount=records.filter(r=>r?.electionId===electionId && r.type!=="REVOCATION" && (!candidateScopeBound || r.candidateVersion!==candidateSnapshot.candidateVersion)).length;
  const candidateProvenanceVerified=candidateScopeBound && archiveBound && versionUnboundCount===0;
  const incomplete=[];
  if(snapshotComplete!==true) incomplete.push('SNAPSHOT_UNCONFIRMED');
  if(!candidateScopeBound) incomplete.push('CANDIDATE_SCOPE_UNVERIFIED');
  if(!candidateProvenanceVerified) incomplete.push('CANDIDATE_PROVENANCE_UNVERIFIED');
  if(unclassifiedVoters) incomplete.push('UNCLASSIFIED_PARTICIPATION');
  if(tally.status!=='RECONSTRUCTED') incomplete.push('TALLY_INPUT_INCOMPLETE');
  if(chain.status==='INCOMPLETE') incomplete.push('CHAIN_INPUT_INCOMPLETE');
  const mismatch=chain.status==='MISMATCH'||comparison.status==='MISMATCH'||(!countsMatch && !unclassifiedVoters && !tally.unclassifiedCount && tally.status==='RECONSTRUCTED');
  const status=mismatch?'MISMATCH':incomplete.length?'INCOMPLETE':'MATCH';
  // Do not disclose candidate totals or individual ledger records via this endpoint (including while results are hidden).
  const discrepancyCounts=Object.create(null);
  for(const d of comparison.discrepancies) discrepancyCounts[d.code]=(discrepancyCounts[d.code]||0)+1;
  return {success:true,status,electionId,checkedAt:readTime,snapshotReadTime:readTime,snapshotComplete:snapshotComplete===true,
    archivedLegacyBallots,scopeComplete:tally.unclassifiedCount===0,verificationComplete:incomplete.length===0,unclassifiedCount:tally.unclassifiedCount,historicalCount:tally.historicalCount,
    chain:{...chain,valid:status==='MATCH',totalVotes:chain.currentCount,invalidCount:chain.issues.length,message:chain.status==='MATCH'?'Internal chain matches snapshot':chain.status==='INCOMPLETE'?'Chain verification incomplete':'Chain discrepancy detected'},
    tally:{status:comparison.status,issues:tally.issues,discrepancyCounts,invalidBallots:tally.invalidBallots,countedBallots:tally.countedBallots},
    candidateSnapshot:{scopeBound:candidateScopeBound,archiveBound,versionUnboundCount,provenanceVerified:candidateProvenanceVerified,externalAnchorVerified:false},
    reconciliation:{activeBallots:tally.activeBallots,votedVoters,historicalVoters,unclassifiedVoters,nonCurrentVotedVoters:historicalVoters+unclassifiedVoters,aggregateVoted,revocations:tally.revocationCount,countsMatch,gradeCountsMatch},incomplete,externalAnchorVerified:false};
}
