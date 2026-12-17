import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {scenarios} from '../cost-01/engine/cb005.mjs'
export function summarize(r){
 const journeys=r.suite==='CB-004'
 const closure=r.suite==='CB-006'
 const stages=['CL-01','CL-02','internal-retally','CL-04','CL-05']
 assert(closure||journeys||r.suite==='CB-005')
 assert.match(r.id,/^[a-f0-9]{10}$/)
 assert(Date.parse(r.started)<Date.parse(r.end))
 assert.equal(r.qualified,false)
 assert.equal(r.providerMatched,false)
 const phases=closure?stages:journeys?Array.from({length:5},(_,i)=>'journey-'+i):scenarios
 assert.deepEqual(r.results.map(x=>x.phase).sort(),[...phases].sort())
 assert.equal(r.recorded,closure?1:journeys?5:4)
 if(journeys)assert.equal(r.distinct,5)
 const byPhase={},seen=new Set()
 const add=(p,reads,writes,rtdb)=>{
  const row=byPhase[p]??={reads:0,writes:0,rtdb:0}
  for(const [k,n] of Object.entries({reads,writes,rtdb})){
   assert(Number.isSafeInteger(n)&&n>=0)
   row[k]+=n
  }
 }
 for(const e of r.events){
  assert((closure&&e.phase==="journey-0")||phases.includes(e.phase)||(!journeys&&e.phase==='preparation'))
  assert(e.at>=Date.parse(r.started)&&e.at<=Date.parse(r.end))
  assert(e.eventId&&!seen.has(e.eventId));seen.add(e.eventId)
  add(e.phase,e.reads,e.writes,e.rtdb)
 }
 const parents=new Set()
 for(const b of r.background){
  const e=r.events.find(x=>x.eventId===b.parentEventId)
  assert(e&&e.path==='/vote'&&b.status===200&&!parents.has(e.eventId))
  assert(b.eventId&&!seen.has(b.eventId));seen.add(b.eventId);parents.add(e.eventId)
  add(e.phase,b.estimatedReads,b.resources.firestoreWrites??0,b.resources.rtdbRequests??0)
 }
 assert.equal(parents.size,closure?1:journeys?5:3)
 if(closure){
  assert.equal(r.distinct,1)
  assert.deepEqual(r.results.map(x=>x.phase),stages)
  assert.deepEqual(r.events.map(e=>e.path),['/settings','/verify','/candidates','/vote/status','/vote','/vote/status','/logout','/verify','ensureScheduledClosure','/vote','retally','/admin/verify-chain','/admin/integrity-check'])
  assert.deepEqual(r.events.map(e=>e.phase),[...Array(7).fill('journey-0'),'preparation',...stages])
  assert(r.events[7].at<r.deadline&&r.events[8].at>=r.deadline)
  assert(r.events.every((e,i)=>e.status===(i===9?409:200)))
  assert(parents.has(r.events[4].eventId))
 }
 for(const x of r.results){
  assert.equal(x.passed,true)
  const events=r.events.filter(e=>e.phase===x.phase)
  assert(events.length)
  if(journeys){
   assert.deepEqual(events.map(e=>e.path),['/settings','/verify','/candidates','/vote/status','/vote','/vote/status','/logout'])
   assert(events.every(e=>e.status===200))
  }else if(!closure)assert.equal(x.after-x.before,['EX-05','EX-06','EX-07'].includes(x.phase)?1:0)
 }
 return byPhase
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 for(const file of process.argv.slice(2))console.log(file,summarize(JSON.parse(readFileSync(file))))
}
