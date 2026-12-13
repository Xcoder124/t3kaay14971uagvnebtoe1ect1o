import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ballotAggregateWrite,projectAggregate} from '../src/lib/aggregate-sync.js';
import {compareTally} from '../src/lib/independent-tally.js';
const env={FIREBASE_PROJECT_ID:'demo'};
const snapshot={electionId:'ABCDEFGHIJ',payload:{president:[{id:'a.b'}],rep12:[{id:'x'},{id:'y'}]}};
const ballot={grade:'11',selections:{president:'a.b',rep12:['x','y']}};
function apply(doc,write){for(const t of write.transform.fieldTransforms){if(!t.increment)continue;const parts=t.fieldPath.replaceAll('`','').split('.');let o=doc;for(const p of parts.slice(0,-1))o=o[p]??={};const k=parts.at(-1);o[k]=(o[k]??0)+Number(t.increment.integerValue);}return doc;}
const base=()=>({electionId:snapshot.electionId,stats:{voted:0,grades:{}},leaderboard:{},aggregateCatalog:snapshot});
test('one transform covers ballot, grade and every selection; revocation reverses it',()=>{const d=base();const w=ballotAggregateWrite(env,ballot,1);assert.equal(w.currentDocument.exists,true);assert.equal(w.transform.fieldTransforms.length,9);apply(d,w);let p=projectAggregate(d,snapshot);assert.equal(p.stats.voted,1);assert.equal(p.stats.grades['11'].voted,1);assert.equal(p.leaderboard.rep12[1].votes,1);assert.equal(p.leaderboard.president[0].breakdown.votes_11,1);apply(d,ballotAggregateWrite(env,ballot,-1));p=projectAggregate(d,snapshot);assert.equal(p.stats.voted,0);assert.equal(p.leaderboard.president[0].votes,0);});
test('legacy missing ballots remain a mismatch',()=>{const d=base();apply(d,ballotAggregateWrite(env,ballot,1));const p=projectAggregate(d,snapshot);const tally={electionId:snapshot.electionId,status:'RECONSTRUCTED',countedBallots:2,gradeTotals:{11:2},leaderboard:p.leaderboard};assert.equal(compareTally(tally,p).status,'MISMATCH');});
test('canonical retally baseline is preserved when new deltas are applied',()=>{const d=base();d.leaderboard={president:[{id:'a.b',votes:5,breakdown:{votes_11:5}}]};apply(d,ballotAggregateWrite(env,ballot,1));assert.equal(projectAggregate(d,snapshot).leaderboard.president[0].votes,6);});
