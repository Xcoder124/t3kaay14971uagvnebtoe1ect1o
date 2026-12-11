import { reconcileSnapshot } from './reconciliation.js';

// Read-only eligibility assessment. It is never a write authorization token.
export function assessResultOperation(snapshot, operation) {
  if (!['retally','publish'].includes(operation)) throw new TypeError('Unknown operation');
  const report = reconcileSnapshot(snapshot);
  const r = report.reconciliation;
  const eligible = report.snapshotComplete === true && report.scopeComplete === true &&
    report.verificationComplete === true && report.chain.status === 'MATCH' &&
    report.candidateSnapshot.provenanceVerified === true &&
    r.unclassifiedVoters === 0 && r.gradeCountsMatch === true &&
    r.activeBallots === r.votedVoters && report.tally.countedBallots === r.votedVoters;
  const evidenceEligible = eligible && (operation === 'retally' || report.status === 'MATCH');
  return { operation, electionId:report.electionId, snapshotReadTime:report.snapshotReadTime,
    status:report.status, evidenceEligible, applied:false, publication:false,
    code:evidenceEligible?'RESULT_WRITE_FENCE_REQUIRED':'RESULT_EVIDENCE_INSUFFICIENT' };
}

// Until all mutation paths participate in a common transaction fence, no writes.
export function resultWriteBlocked() {
  return {success:false,applied:false,code:'RESULT_WRITE_FENCE_REQUIRED',error:'Result changes are disabled in this development checkpoint. Use integrity verification to inspect the election.'};
}

export function selectInternalDashboard({authorized,electionId,aggregate,isLive}) {
  const scoped = authorized === true && !!electionId && aggregate?.electionId === electionId && !!aggregate.stats;
  return {isLive:isLive===true,electionId,scopeVerified:scoped,resultsHidden:!scoped,
    resultsAvailable:scoped,stats:scoped?aggregate.stats:{},leaderboard:scoped?(aggregate.leaderboard||{}):{},
    lastUpdated:scoped&&Number.isFinite(aggregate.updatedAtMs)?new Date(aggregate.updatedAtMs).toISOString():null};
}
