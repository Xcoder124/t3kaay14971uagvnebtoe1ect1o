import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {archive,history,normalize,trends,endpointComparison,renderHistory} from '../scripts/cost-analysis/history.mjs';
const rev='a'.repeat(40);function run(n,h='a',day='01'){const s={events:20,successfulHttpOperations:20,httpErrors:0,totals:{estimatedReads:n},reportedEvents:{estimatedReads:20},latencyMs:{count:20,p95:100},successfulHttpReadsPerOperation:n/20};return {manifest:{schemaVersion:1,benchmark:'CB-002',mode:'manual',synthetic:false,status:'conditional',uniqueMeters:20,inputSha256:h.repeat(64),requestedWindow:{start:`2026-01-${day}T00:00:00Z`,end:`2026-01-${day}T01:00:00Z`}},report:{status:'conditional',summary:s,endpoints:[{endpoint:'GET /settings',...s}]}}}
function store(fn){const d=mkdtempSync(join(tmpdir(),'history-'));try{fn(d)}finally{rmSync(d,{recursive:true,force:true})}}
test('archive round trip and deduplication',()=>store(d=>{const a=archive(d,run(100),rev);assert.equal(archive(d,run(100),rev),a);assert.equal(history(d).length,1)}));
test('revision versions retained',()=>store(d=>{archive(d,run(100),rev);archive(d,run(100),'b'.repeat(40));assert.equal(history(d).length,2)}));
test('tampering rejected',()=>store(d=>{const id=archive(d,run(100),rev);writeFileSync(join(d,id+'.json'),'{}');assert.throws(()=>history(d))}));
test('unsafe endpoint rejected',()=>{const r=run(100);r.report.endpoints[0].endpoint='GET /private/123';assert.throws(()=>normalize(r,rev))});
test('extra fields stripped',()=>{const r=run(100);r.report.secret='hidden';assert.ok(!JSON.stringify(normalize(r,rev)).includes('hidden'))});
test('invalid revision rejected',()=>assert.throws(()=>normalize(run(100),'bad')));
test('endpoint improvement',()=>assert.equal(endpointComparison(run(100),run(80,'b'))[0].classification,'improvement'));
test('endpoint missing counter',()=>{const b=run(80,'b');b.report.endpoints[0].reportedEvents={};assert.equal(endpointComparison(run(100),b)[0].classification,'unavailable')});
test('endpoint missing',()=>{const b=run(80,'b');b.report.endpoints=[];assert.equal(endpointComparison(run(100),b)[0].classification,'not_comparable')});
test('ordered trends and no certification',()=>store(d=>{archive(d,run(80,'b','02'),rev);archive(d,run(100),rev);const t=trends(history(d),'CB-002','manual');assert.deepEqual(t.points.map(p=>p.reads),[100,80]);assert.equal(t.benchmarkAccepted,false);assert.equal(t.comparisons.length,1);assert.match(renderHistory(t),/Exploratory only/)}));
test('mode filtering',()=>store(d=>{archive(d,run(100),rev);assert.equal(trends(history(d),'CB-002','fixture').points.length,0)}));
test('same input not comparable',()=>assert.equal(endpointComparison(run(100),run(100))[0].classification,'not_comparable'));
