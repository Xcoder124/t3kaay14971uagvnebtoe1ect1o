import { validElectionId } from './election-scope.js';
export function participation(voter, electionId) {
  if (!validElectionId(electionId)) throw new Error('ELECTION_ID_UNAVAILABLE');
  if (!voter) return 'MISSING';
  if (voter.hasVoted !== true) return 'PENDING';
  if (!validElectionId(voter.votedElectionId)) return 'UNCLASSIFIED';
  return voter.votedElectionId === electionId ? 'VOTED' : 'HISTORICAL';
}
