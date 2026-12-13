import {test} from 'node:test';import assert from 'node:assert/strict';import {compareRuns} from '../scripts/cost-analysis/comparator.mjs';
function run(n,hash='a'){return {manifest:{schemaVersion:1,benchmark:'CB-002',mode:'manual',synthetic:false,status:'conditional',uniqueMeters:20,inputSha256:hash.repeat(64),requestedWindow:{start:'2026-01-01T00:00:00Z',end:'2026-01-01T01:00:00Z'}},report:{status:'conditional',summary:{events:20,successfulHttpOperations:20,totals:{estimatedReads:n},reportedEvents:{estimatedReads:20},latencyMs:{count:20,p95:100},successfulHttpReadsPerOperation:n/20},endpoints:[{endpoint:'GET /settings',events:20,successfulHttpOperations:20,httpErrors:0}]}}}
const pair=()=>[run(100),run(80,'b')];const metric=r=>r.rows[0];
test('improvement',()=>assert.equal(metric(compareRuns(...pair())).classification,'improvement'));
test('regression',()=>assert.equal(metric(compareRuns(run(100),run(120,'b'))).classification,'regression'));
test('threshold boundary',()=>assert.equal(metric(compareRuns(run(100),run(110,'b'))).classification,'stable'));
test('zero baseline',()=>assert.equal(metric(compareRuns(run(0),run(10,'b'))).classification,'zero_baseline'));
test('missing counters',()=>assert.equal(compareRuns(...pair()).rows[1].classification,'unavailable'));
test('partial counter coverage',()=>{const [a,b]=pair();b.report.summary.reportedEvents.estimatedReads=19;assert.equal(metric(compareRuns(a,b)).classification,'unavailable')});
for(const [name,change,reason] of [['benchmark',b=>b.manifest.benchmark='CB-003','BENCHMARK_MISMATCH'],['window',b=>b.manifest.requestedWindow=null,'WINDOW_NOT_MATCHED'],['workload',b=>b.report.endpoints[0].events=19,'WORKLOAD_MISMATCH'],['mode',b=>{b.manifest.mode='fixture';b.manifest.synthetic=true},'MODE_MISMATCH'],['same input',b=>b.manifest.inputSha256='a'.repeat(64),'SAME_INPUT']])test(name,()=>{const [a,b]=pair();change(b);const r=compareRuns(a,b);assert.ok(r.reasons.includes(reason));assert.equal(metric(r).classification,'not_comparable')});
test('invalid artifact',()=>{const [a,b]=pair();b.manifest.status='invalid';assert.throws(()=>compareRuns(a,b))});
test('invalid policy',()=>assert.throws(()=>compareRuns(...pair(),{threshold:-1})));
test('low sample latency',()=>{const [a,b]=pair();b.report.summary.latencyMs.count=1;assert.equal(compareRuns(a,b).rows.find(x=>x.metric==='latencyMs.p95').classification,'unavailable')});
test('never certifies',()=>assert.equal(compareRuns(...pair()).benchmarkAccepted,false));
