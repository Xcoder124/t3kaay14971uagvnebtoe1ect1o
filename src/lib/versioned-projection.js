import { validElectionId } from './election-scope.js';
import { rtdbTransaction } from './firebase.js';
// Preserve sub-millisecond precision of Firestore versions.
export function versionKey(value) {
  const m = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!m || !Number.isFinite(Date.parse(value))) throw new Error('SOURCE_VERSION_UNAVAILABLE');
  return `${m[1]}.${(m[2] || '').padEnd(9,'0')}Z`;
}
export function mergeLifecycleProjection(current, incoming) {
  if (!validElectionId(incoming?.electionId) || !Number.isSafeInteger(incoming.configVersion) || incoming.configVersion < 1) throw new Error('INVALID_PROJECTION');
  const source = versionKey(incoming.sourceUpdateTime);
  if (current?.sourceUpdateTime && versionKey(current.sourceUpdateTime) >= source) return current;
  return { ...(current || {}), ...incoming, sourceUpdateTime: source };
}
export async function publishLifecycleProjection(env, scope, config, lifecycle, transaction=rtdbTransaction) {
  if (scope?.electionId !== config?.electionId || (scope.configVersion ?? 1) !== config.configVersion) throw new Error('STALE_CONFIG');
  const op=config.operational;
  for(const k of ['isLive','isPaused','isQueue','isMockElection']) if(typeof op?.[k] !== 'boolean') throw new Error('INVALID_PROJECTION');
  const incoming={electionId:scope.electionId, configVersion:config.configVersion, sourceUpdateTime:versionKey(scope._updateTime), isLive:op.isLive,isPaused:op.isPaused,isQueue:op.isQueue,isMockElection:op.isMockElection,lifecycleState:lifecycle.state || 'UNCONFIGURED', votingClosesAtMs:config.schedule?.voting?.closesAtMs??null, canVoteNow:lifecycle.canVoteNow===true};
  return transaction(env,'status',current=>mergeLifecycleProjection(current,incoming));
}
export function rosterIdentity(scope, control) {
  if (!validElectionId(scope?.electionId) || control?.electionId !== scope.electionId || !Number.isSafeInteger(control.revision) || control.revision < 0) throw new Error('INVALID_ROSTER_SCOPE');
  return { electionId:scope.electionId, scopeVersion:versionKey(scope._updateTime), controlVersion:versionKey(control._updateTime), revision:control.revision };
}
export function rosterMatches(roster, identity) {
  return !!roster && Array.isArray(roster.voters) && roster.count === roster.voters.length && Object.keys(identity).every(k=>roster[k]===identity[k]);
}
export function rosterCacheKey(env, identity) {
  return `voters:roster:${JSON.stringify([env.FIREBASE_PROJECT_ID, identity.electionId,identity.scopeVersion,identity.controlVersion,identity.revision])}`;
}

export function mergeVoterProjection(current, incoming) {
  if (!validElectionId(incoming?.electionId)) throw new Error('INVALID_PROJECTION');
  const sourceUpdateTime = versionKey(incoming.sourceUpdateTime);
  if (current?.sourceUpdateTime && versionKey(current.sourceUpdateTime) >= sourceUpdateTime) return current;
  return { ...incoming, sourceUpdateTime };
}
export async function publishVoterProjection(env, voterId, sourceUpdateTime, status) {
  if (!/^[a-f0-9]{64}$/.test(voterId)) throw new Error('INVALID_VOTER_ID');
  return rtdbTransaction(env, `voterStatus/${voterId}`, current =>
    mergeVoterProjection(current, { ...status, sourceUpdateTime }));
}
