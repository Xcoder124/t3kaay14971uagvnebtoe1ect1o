import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {summarize} from './summarize.mjs'
for(const id of ['CB-004','CB-005','CB-006']){
 const load=()=>JSON.parse(readFileSync(new URL('./'+id+'.json',import.meta.url)))
 test(id+' complete evidence',()=>assert.ok(summarize(load())))
 for(const [key,fn] of Object.entries({
  missing:r=>r.results.pop(),failed:r=>r.results[0].passed=false,
  duplicated:r=>r.events.push(r.events[0]),unlinked:r=>r.background[0].parentEventId='missing',
  count:r=>r.recorded++,negative:r=>r.events[0].reads=-1,
  qualification:r=>r.qualified=true
 }))test(id+' rejects '+key,()=>{const r=load();fn(r);assert.throws(()=>summarize(r))})
}
import {project} from './budget.mjs'
test('five full journeys',()=>assert.deepEqual(project({journeys:5}),{qualified:false,estimatedReads:97,recordedWriteModel:30,rtdbRequests:45}))
test('ten exception blocks exclude setup',()=>assert.deepEqual(project(Object.fromEntries(Array.from({length:10},(_,i)=>['EX-'+String(i+1).padStart(2,'0'),1]))),{qualified:false,estimatedReads:60,recordedWriteModel:24,rtdbRequests:17}))
test('reject invalid workload counts',()=>{for(const p of [{preparation:1},{journeys:-1},{'EX-01':0.5}])assert.throws(()=>project(p))})
test('closure rejects an early trigger or accepted late ballot',()=>{
 for(const change of [r=>r.deadline=r.events[8].at+1,r=>r.events[9].status=200]){
  const r=JSON.parse(readFileSync(new URL('./CB-006.json',import.meta.url)))
  change(r)
  assert.throws(()=>summarize(r))
 }
})
