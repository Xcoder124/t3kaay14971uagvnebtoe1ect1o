// Read-only verification of the existing v1 ledger format. No I/O or mutation.
import crypto from 'node:crypto';
import { stableStringify } from './crypto.js';
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const validId = s => typeof s === 'string' && /^[A-Za-z0-9]{10}$/.test(s);
const validSelections = s => s && typeof s === 'object' && !Array.isArray(s) && Object.values(s).every(v => typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string')));

// heads: actual _meta documents with _docId, not synthesized from ballots.
// snapshotComplete is a caller assertion, NOT a proof of a consistent database snapshot.
export function verifyChainCompleteness({ electionId, records, heads, snapshotComplete = false }) {
  if (!validId(electionId) || !Array.isArray(records) || !Array.isArray(heads)) throw new TypeError('Invalid chain verification input');
  const shards = new Map(Array.from({length:64}, (_,i)=>[`chain_${electionId}_shard_${String(i).padStart(2,'0')}`, []]));
  const issues = [], incomplete = [];
  const flag = (code, shardId, sequence) => issues.push({code,...(shards.has(shardId)?{shardId}:{}),...(Number.isSafeInteger(sequence)?{sequence}:{})});
  const docs = new Set(), headMap = new Map();
  let historicalCount=0, unclassifiedCount=0, currentCount=0;
  for (const r of records) {
    if (!validId(r?.electionId)) { unclassifiedCount++; continue; }
    if (r.electionId !== electionId) { historicalCount++; continue; }
    currentCount++;
    if (!shards.has(r.shardId)) { flag('INVALID_SHARD'); continue; }
    if (typeof r._docId !== 'string' || !r._docId || docs.has(r._docId)) flag('INVALID_OR_DUPLICATE_DOCUMENT',r.shardId,r.sequence);
    docs.add(r._docId);
    if (!Number.isSafeInteger(r.sequence) || r.sequence<1) { flag('INVALID_SEQUENCE',r.shardId); continue; }
    shards.get(r.shardId).push(r);
  }
  for (const h of heads) {
    if (!shards.has(h?._docId)) {
      if (h?.electionId === electionId || (typeof h?._docId === 'string' && h._docId.startsWith(`chain_${electionId}_`))) flag('INVALID_HEAD_SHARD');
      continue;
    }
    if (headMap.has(h._docId)) flag('DUPLICATE_HEAD',h._docId);
    headMap.set(h._docId,h);
    if (h.electionId !== electionId || !Number.isSafeInteger(h.count) || h.count<1 || !hex(h.hash)) flag('INVALID_HEAD',h._docId);
  }
  let activeShards=0;
  for (const [shardId, rows] of shards) {
    const head = headMap.get(shardId);
    if (!rows.length && !head) continue;
    activeShards++;
    rows.sort((a,b)=>a.sequence-b.sequence);
    let prev=`GENESIS_${shardId}`;
    const seen=new Set(), revoked=new Set();
    for (let i=0;i<rows.length;i++) {
      const r=rows[i], seq=r.sequence;
      if (seq !== i+1) flag('SEQUENCE_DISCONTINUITY',shardId,seq);
      if (r.prevHash !== prev) flag('PREVIOUS_HASH_MISMATCH',shardId,seq);
      let payload;
      if (r.type==='REVOCATION') {
        if (!hex(r.targetReceipt) || r._docId !== `revoke_${digest(String(r.targetReceipt))}` || !seen.has(r.targetReceipt) || revoked.has(r.targetReceipt)) flag('INVALID_REVOCATION',shardId,seq);
        else revoked.add(r.targetReceipt);
        if (hex(r.targetReceipt)) payload=`REVOKE:${r.targetReceipt}:${r.prevHash}`;
      } else if (r.type===undefined || r.type==='BALLOT') {
        if (!hex(r.receipt) || r._docId!==r.receipt || seen.has(r.receipt) || !validSelections(r.selections)) flag('INVALID_BALLOT_RECORD',shardId,seq);
        else { seen.add(r.receipt); payload=r.receipt+r.prevHash+stableStringify(r.selections); }
      } else flag('UNKNOWN_RECORD_TYPE',shardId,seq);
      if (!hex(r.hash) || payload===undefined || digest(payload)!==r.hash) flag('HASH_MISMATCH',shardId,seq);
      prev=r.hash;
    }
    if (!head) flag('MISSING_HEAD',shardId);
    else {
      if (head.count!==rows.length) flag('HEAD_COUNT_MISMATCH',shardId);
      if (head.hash!==prev) flag('HEAD_HASH_MISMATCH',shardId);
    }
  }
  if (snapshotComplete!==true) incomplete.push('SNAPSHOT_COMPLETENESS_UNCONFIRMED');
  if (unclassifiedCount) incomplete.push('UNCLASSIFIED_RECORDS');
  const status=issues.length?'MISMATCH':incomplete.length?'INCOMPLETE':'MATCH';
  return {electionId,status,chainVerified:status==='MATCH',empty:currentCount===0, currentCount,historicalCount,unclassifiedCount,activeShards,issues,incomplete,hashFormat:'existing-v1',externalAnchorVerified:false};
}
