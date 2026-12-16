import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluate,fixture,scenarios,runOffline} from './cb005.mjs';
for(const id of scenarios){
 test(id+' expected contract',()=>assert.equal(evaluate(id,fixture(id)),true));
 test(id+' rejects extra ballot',()=>{const e=fixture(id);e.after++;assert.equal(evaluate(id,e),false)});
 test(id+' rejects foreign scope',()=>{const e=fixture(id);e.evidenceScope='foreign';assert.equal(evaluate(id,e),false)});
 test(id+' rejects server failure',()=>{const e=fixture(id);e.first={status:503,body:{}};assert.equal(evaluate(id,e),false)});
}
test('replay must preserve receipt',()=>{const e=fixture('EX-05');e.second.body.receipt='c'.repeat(64);assert.equal(evaluate('EX-05',e),false)});
test('logout must invalidate session',()=>{const e=fixture('EX-10');e.second.status=200;assert.equal(evaluate('EX-10',e),false)});
test('QR HTTP 200 alone is insufficient',()=>{const e=fixture('EX-07');e.first.body.outcome='review';assert.equal(evaluate('EX-07',e),false)});
test('recovery must match election',()=>{const e=fixture('EX-06');e.recovery.body.electionId='foreign';assert.equal(evaluate('EX-06',e),false)});
test('50 sanitized fixture observations',()=>{const r=runOffline();assert.equal(r.length,50);assert.ok(r.every(x=>x.passed));assert.ok(r.every(x=>Object.keys(x).length===4))});
