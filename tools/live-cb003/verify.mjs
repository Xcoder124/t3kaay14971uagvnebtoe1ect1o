import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
export function summarize(report){
  const {plan,events}=report
  assert.equal(report.benchmark,'CB-003')
  assert.equal(report.status,'counts-checked')
  assert.equal(report.qualified,false)
  assert.equal(report.providerMatched,false)
  assert.equal(report.pending,null)
  assert.match(plan.run,/^[a-f0-9]{32}$/)
  assert.match(plan.electionId,/^[a-zA-Z0-9]{10}$/)
  const {base,size,batches}=plan
  assert([base,size,batches,plan.version,plan.revision].every(Number.isSafeInteger))
  assert(base>=0&&size>=1&&size<=50&&batches>=1&&batches<=10&&size*batches<=250)
  assert.equal(report.registered,size*batches)
  assert.equal(events.length,batches)
  const ids=new Set()
  let last=plan.serverTimeMs,reads=0,writes=0
  assert(Number.isSafeInteger(last))
  for(const [i,e] of events.entries()){
    assert.equal(e.n,i+1)
    assert.equal(e.added,size)
    assert.equal(e.updated,0)
    assert.equal(e.total,base+(i+1)*size)
    assert.match(e.eventId,/^[0-9a-f-]{36}$/)
    assert(!ids.has(e.eventId))
    ids.add(e.eventId)
    assert([e.at,e.verifiedAtMs,e.estimatedReads,e.recordedWrites,e.aggregationRequests].every(x=>Number.isSafeInteger(x)&&x>=0))
    assert(e.at>=last&&e.verifiedAtMs>=e.at)
    last=e.verifiedAtMs
    reads+=e.estimatedReads
    writes+=e.recordedWrites
  }
  return {benchmark:'CB-003',run:plan.run,initial:base,registered:report.registered,final:base+report.registered,
    estimatedBatchReads:reads,recordedBatchWrites:writes,qualified:false,providerMatched:false}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(summarize(JSON.parse(readFileSync(process.argv[2]))),null,2))}
  catch{console.error('Incomplete or inconsistent CB-003 export. Preserve the journal and review the run.');process.exitCode=1}
}
