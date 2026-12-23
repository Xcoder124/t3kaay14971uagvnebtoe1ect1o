import { bindingCall } from "./read-telemetry.js";
import crypto from 'node:crypto';
import { validElectionId } from './election-scope.js';
import { participation } from './participation.js';
import { buildSetWrite, buildDeleteWrite, firestoreGet, firestoreSnapshotAnchor } from './firebase.js';
import { sealJson, openSealedJson, receiptCommitment, timingSafeEqualString, HEX64, deriveSubkey } from './crypto.js';

// Flat, election-scoped document IDs preserve the existing bounded cleanup query.
export function recoveryPath(electionId, voterId) {
  if (!validElectionId(electionId) || typeof voterId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(voterId)) throw new Error('INVALID_RECOVERY_SCOPE');
  return `receipt_recovery/${electionId}_${voterId}`;
}
export function recoveryMirrorKey(electionId, voterId) {
  recoveryPath(electionId, voterId);
  return `receipt_recovery/${electionId}/${voterId}.json`;
}
export function qrTransactionPath(electionId, txId) {
  if (!validElectionId(electionId) || typeof txId !== 'string' || !/^[a-f0-9]{32}$/.test(txId)) throw new Error('INVALID_RECOVERY_TRANSACTION');
  return `qr_recoveries/${electionId}_${txId}`;
}
export function qrTransactionOwnerTag(env, electionId, voterId, txId) {
  recoveryPath(electionId, voterId);
  qrTransactionPath(electionId, txId);
  if (typeof env.VOTE_SIGN_SECRET !== 'string' || !env.VOTE_SIGN_SECRET) throw new Error('RECOVERY_KEY_UNAVAILABLE');
  return crypto.createHmac('sha256', deriveSubkey(env.VOTE_SIGN_SECRET, 'qr-status-owner-v2')).update(JSON.stringify([electionId, voterId, txId])).digest('hex');
}
const validBallotKey = key => typeof key === 'string' && /^(?:[a-f0-9]{64}|assisted:[a-f0-9]{32})$/.test(key);
const validShard = (electionId, shardId) => typeof shardId === 'string' && new RegExp(`^chain_${electionId}_shard_(?:[0-5][0-9]|6[0-3])$`).test(shardId);
export function makeRecoveryRecord(env, { electionId, voterId, ballotKey, receipt, hash, shardId, expiresAtMs }, seal = obj => { if (typeof env.VOTE_SIGN_SECRET !== "string" || !env.VOTE_SIGN_SECRET) throw new Error("RECOVERY_KEY_UNAVAILABLE"); return sealJson(env, obj); }) {
  recoveryPath(electionId, voterId);
  if (!validBallotKey(ballotKey) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0 || typeof receipt !== "string" || !HEX64.test(receipt) || typeof hash !== "string" || !HEX64.test(hash) || !validShard(electionId, shardId)) throw new Error('INVALID_RECOVERY_RECORD');
  const sealed = seal({ electionId, voterId, ballotKey, expiresAtMs, receipt, hash, shardId });
  if (typeof sealed !== "string" || !sealed) throw new Error("INVALID_RECOVERY_RECORD");
  return { schemaVersion: 2, electionId, ballotKey, expiresAtMs, sealed };
}
export function recoveryWrite(env, electionId, voterId, record) {
  if (record?.schemaVersion !== 2 || record.electionId !== electionId) throw new Error('INVALID_RECOVERY_SCOPE');
  // The ballot commit must also conditionally update the same voter document.
  return buildSetWrite(env, recoveryPath(electionId, voterId), record, { merge: false });
}
export async function getRecovery(env, electionId, voterId, { readTime } = {}) {
  const path = recoveryPath(electionId, voterId);
  const record = await firestoreGet(env, path, { readTime });
  if (record && record._docId !== path.split("/")[1]) throw new Error("INVALID_RECOVERY_DOCUMENT");
  return record;
}
export function recoveryDeleteWrite(env, electionId, voterId, record) {
  if (record?.schemaVersion !== 2 || record.electionId !== electionId || (record._docId && record._docId !== recoveryPath(electionId, voterId).split("/")[1]) || typeof record._updateTime !== 'string' || !record._updateTime) throw new Error('INVALID_RECOVERY_VERSION');
  return buildDeleteWrite(env, recoveryPath(electionId, voterId), { updateTime: record._updateTime });
}
export function openVerifiedRecovery(env, record, { electionId, voterId, voter, ballotKey, now = Date.now(), open = blob => openSealedJson(env, blob) }) {
  recoveryPath(electionId, voterId);
  if (!Number.isSafeInteger(now) || !record || record.schemaVersion !== 2 || record.electionId !== electionId || !Number.isSafeInteger(record.expiresAtMs) || record.expiresAtMs <= now || !validBallotKey(record.ballotKey) || (ballotKey !== undefined && record.ballotKey !== ballotKey)) return null;
  if (voter?.hasVoted !== true || voter.votedElectionId !== electionId || typeof voter.ballotCommit !== 'string' || !HEX64.test(voter.ballotCommit)) return null;
  if (typeof env.VOTE_SIGN_SECRET !== "string" || !env.VOTE_SIGN_SECRET || typeof record.sealed !== "string") return null;
  let saved;
  try { saved = open(record.sealed); } catch { return null; }
  if (!saved || saved.electionId !== electionId || saved.voterId !== voterId || saved.ballotKey !== record.ballotKey || saved.expiresAtMs !== record.expiresAtMs || typeof saved.receipt !== 'string' || !HEX64.test(saved.receipt) || typeof saved.hash !== 'string' || !HEX64.test(saved.hash) || !validShard(electionId, saved.shardId)) return null;
  if (!timingSafeEqualString(voter.ballotCommit, receiptCommitment(env, voterId, saved.receipt))) return null;
  return { receipt: saved.receipt, hash: saved.hash, shardId: saved.shardId };
}
// One server-assigned read time covers election identity, receipt and voter commitment.
// Only call this with the identity from a verified voter session (never a request-body voter ID).
export async function readVerifiedElectionRecovery(env, { electionId, voterId, ballotKey, now, clock = Date.now, open }) {
  recoveryPath(electionId, voterId);
  const anchor = await firestoreSnapshotAnchor(env, 'settings/electionStatus');
  if (anchor.document.electionId !== electionId) return { status: 'SESSION_CHANGED' };
  const voter = await firestoreGet(env, `voters/${voterId}`, { readTime: anchor.readTime });
  const state = participation(voter, electionId);
  if (state === 'UNCLASSIFIED') return { status: 'UNCLASSIFIED', electionId };
  if (state !== 'VOTED') return { status: 'NONE', electionId, recorded: false };
  const record = await getRecovery(env, electionId, voterId, { readTime: anchor.readTime });
  const saved = openVerifiedRecovery(env, record, { electionId, voterId, voter, ballotKey, now: now ?? clock(), open });
  return saved ? { status: 'CONFIRMED', electionId, recorded: true, ...saved }
    : { status: 'RECORDED_RECEIPT_UNAVAILABLE', electionId, recorded: true, receiptAvailable: false };
}
// Optional mirror only. Never used to authorize a recovery; stale mirrors cannot override Firestore.
export async function putRecovery(env, electionId, voterId, record) {
  if (env.ENABLE_RECEIPT_R2_MIRROR !== "true" || !env.BACKUP_BUCKET || record?.schemaVersion !== 2 || record.electionId !== electionId) return false;
  const key = recoveryMirrorKey(electionId, voterId);
  try { await bindingCall(env.BACKUP_BUCKET, 'r2', 'put', key, JSON.stringify(record), { httpMetadata: { contentType: 'application/json' } }); return true; }
  catch { return false; }
}
