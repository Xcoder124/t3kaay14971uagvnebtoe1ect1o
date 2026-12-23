import { participation } from './participation.js';

// Presentation only. Never use this projection to authorize a ballot or deletion.
export function participationView(voter, electionId) {
  const state = participation(voter, electionId);
  const voted = state === 'VOTED';
  const unknown = state === 'UNCLASSIFIED' || state === 'MISSING';
  const assisted = voted && (voter.assistedVoted === true || voter.votingStatus === 'ASSISTED VOTED');
  const missed = (state === 'PENDING' || state === 'HISTORICAL') && voter.isMissed === true && voter.missedElectionId === electionId;
  return {
    participation: state, electionId, hasVoted: voted ? true : unknown ? null : false,
    deletionProtected: state !== 'PENDING',
    isMissed: missed, assistedVoted: assisted,
    integrityStatus: voted ? (voter.integrityStatus || 'UNKNOWN') : unknown ? 'UNKNOWN' : 'PENDING',
    votingStatus: voted ? (assisted ? 'ASSISTED VOTED' : 'VOTED') : unknown ? 'UNCLASSIFIED' : missed ? 'MISSED' : state === 'HISTORICAL' ? 'HISTORICAL' : 'PENDING'
  };
}
