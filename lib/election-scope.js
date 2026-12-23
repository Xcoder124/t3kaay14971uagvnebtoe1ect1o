import { firestoreGet, buildSetWrite } from './firebase.js';
export const validElectionId = id => typeof id === 'string' && /^[A-Za-z0-9]{10}$/.test(id);
export async function requireElectionScope(env) {
  const doc = await firestoreGet(env, 'settings/electionStatus');
  if (doc === null) {
    const error = new Error('First election setup is required.');
    error.code = 'FIRST_SETUP_REQUIRED';
    throw error;
  }
  if (!validElectionId(doc?.electionId) || !doc?._updateTime) throw new Error('ELECTION_ID_UNAVAILABLE');
  return doc;
}
export function electionScopeGuard(env, doc) {
  return { verify: buildSetWrite(env, 'settings/electionStatus', {}).update.name, currentDocument: { updateTime: doc._updateTime } };
}
export function classifyBallots(records, id) {
  if (!validElectionId(id)) throw new Error('ELECTION_ID_UNAVAILABLE');
  const current = [], historical = [], unclassified = [];
  for (const record of records) {
    if (!validElectionId(record.electionId)) unclassified.push(record);
    else if (record.electionId === id) current.push(record);
    else historical.push(record);
  }
  return { current, historical, unclassified };
}
