import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeLifecycleProjection, mergeVoterProjection, versionKey, rosterIdentity, rosterMatches } from '../src/lib/versioned-projection.js';
import { evolveQueue, queueStatus } from '../src/lib/election-queue.js';
import { participationView } from '../src/lib/participation-view.js';
import { makeRecoveryRecord, openVerifiedRecovery } from '../src/lib/recovery-store.js';
import { receiptCommitment } from '../src/lib/crypto.js';

const id = 'TestElect1', old = 'TestElect0';
const earlier = '2026-12-11T01:00:00.123456Z', later = '2026-12-11T01:00:00.123457Z';

test('out-of-order lifecycle and voter projections preserve the latest source version', () => {
  const active = { electionId: id, sourceUpdateTime: later, configVersion: 2, isLive: true };
  assert.equal(mergeLifecycleProjection(active, { ...active, sourceUpdateTime: earlier, configVersion: 3 }), active);
  const voter = { electionId: id, sourceUpdateTime: later, hasVoted: true };
  assert.equal(mergeVoterProjection(voter, { electionId: old, sourceUpdateTime: earlier, hasVoted: false }), voter);
  assert.ok(versionKey(earlier) < versionKey(later));
});

test('cached roster from an earlier control revision or election is rejected', () => {
  const scope = { electionId: id, _updateTime: earlier };
  const control = { electionId: id, _updateTime: earlier, revision: 1 };
  const identity = rosterIdentity(scope, control);
  const roster = { ...identity, voters: [], count: 0 };
  assert.equal(rosterMatches(roster, identity), true);
  assert.equal(rosterMatches(roster, rosterIdentity(scope, { ...control, _updateTime: later, revision: 2 })), false);
  assert.equal(rosterMatches(roster, rosterIdentity({ ...scope, electionId: old }, { ...control, electionId: old })), false);
});

test('participation distinguishes historic, missed, current and unclassified records', () => {
  assert.equal(participationView({ hasVoted: true, votedElectionId: old }, id).participation, 'HISTORICAL');
  assert.equal(participationView({ hasVoted: true, votedElectionId: old, isMissed: true, missedElectionId: id }, id).isMissed, true);
  assert.equal(participationView({ hasVoted: true, votedElectionId: id }, id).hasVoted, true);
  assert.equal(participationView({ hasVoted: true }, id).hasVoted, null);
  assert.equal(participationView({ hasVoted: false, isMissed: true, missedElectionId: old }, id).isMissed, false);
});

test('queue admission is scoped and tickets expire while retaining ownership', () => {
  const uid = 'a'.repeat(64);
  const options = { electionId: id, grade: 11, uid, now: 100 };
  const state = evolveQueue(null, { ...options, action: 'join', expiresAtMs: 200 });
  assert.equal(queueStatus(state, options).status, 'active');
  assert.equal(queueStatus(state, { ...options, electionId: old }).status, 'unavailable');
  assert.equal(queueStatus(state, { ...options, now: 200 }).status, 'expired');
});

test('ordinary receipt recovery requires current participation, ownership and expiry', () => {
  const env = { VOTE_SIGN_SECRET: 'synthetic-secret' };
  const voterId = 'c'.repeat(64), receipt = 'a'.repeat(64), hash = 'b'.repeat(64);
  const options = { electionId: id, voterId, ballotKey: 'c'.repeat(64), receipt, hash, shardId: 'chain_TestElect1_shard_01', expiresAtMs: 200 };
  const recovery = makeRecoveryRecord(env, options);
  const voter = { hasVoted: true, votedElectionId: id, ballotCommit: receiptCommitment(env, voterId, receipt) };
  assert.equal(openVerifiedRecovery(env, recovery, { ...options, voter, now: 199 }).receipt, receipt);
  assert.equal(openVerifiedRecovery(env, recovery, { ...options, voter, now: 200 }), null);
  assert.equal(openVerifiedRecovery(env, recovery, { ...options, voter, voterId: 'd'.repeat(64), now: 199 }), null);
  assert.equal(openVerifiedRecovery(env, recovery, { ...options, voter: { ...voter, votedElectionId: old }, now: 199 }), null);
});
