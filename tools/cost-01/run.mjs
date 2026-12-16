import {sweep} from './sweep.mjs'
import {readFileSync,writeFileSync,mkdirSync,appendFileSync,readdirSync,lstatSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {register,local,check,validatePlan} from './registration.mjs'
import {runOffline} from './engine/cb005.mjs'
import {run as closure} from './engine/cb006.mjs'
import {fixture} from './engine/closure-fixture.mjs'
const root=fileURLToPath(new URL('.',import.meta.url))
const read=p=>JSON.parse(readFileSync(p))
const digest=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const files=d=>readdirSync(d).filter(n=>n!=='manifest.json').sort()
const hashes=d=>Object.fromEntries(files(d).map(n=>{
  check(lstatSync(join(d,n)).isFile(),'unexpected directory or link')
  return [n,digest(join(d,n))]
}))
export function verify(d){
  const manifest=read(join(d,'manifest.json'))
  check(JSON.stringify(hashes(d))===JSON.stringify(manifest.files),'manifest mismatch')
  check(['journal.jsonl','summary.json','plan.json'].every(n=>n in manifest.files),'missing evidence')
  const summary=read(join(d,'summary.json'))
  check(summary.runId===manifest.runId&&summary.status===manifest.status,'invalid status')
  const events=readFileSync(join(d,'journal.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x))
  check(events.every((e,i)=>e.sequence===i&&e.runId===summary.runId),'journal sequence')
  if(summary.status==='complete'){
    const p=read(join(d,'plan.json'))
    validatePlan(p)
    const entries=events.filter(x=>x.event==='verified')
    check(entries.length===p.batches&&entries.every((x,i)=>x.n===i+1&&x.added===p.batchSize&&x.updated===0&&x.roster===x.n*p.batchSize),'partial batches')
    check(summary.registered===p.batchSize*p.batches&&summary.qualified===false,'invalid denominator')
  }
  return summary
}
export async function run(dir,plan,adapter=local()){
  validatePlan(plan)
  mkdirSync(dir,{mode:0o700})
  const runId=randomUUID()
  const write=(name,obj)=>writeFileSync(join(dir,name),JSON.stringify(obj,null,2)+'\n',{flag:'wx',mode:0o600,flush:true})
  let sequence=0,stage='replay'
  const record=event=>appendFileSync(join(dir,'journal.jsonl'),JSON.stringify({runId,sequence:sequence++,...event})+'\n',{flush:true,mode:0o600})
  const summary={runId,status:'failed',qualified:false,liveRequests:0,registered:null,mode:'historical replay and local contracts',started:new Date().toISOString()}
  write('plan.json',plan)
  record({event:'begin'})
  try{
    const execute=(file,...args)=>execFileSync(process.execPath,[file,...args],{cwd:root,stdio:['ignore','pipe','pipe']})
    execute('verify.mjs','snapshot/runs','snapshot/day',join(dir,'history.json'))
    const history=read(join(dir,'history.json'))
    check(JSON.stringify(history)===JSON.stringify(read('verified.json')),'history drift')
    const comparison=JSON.parse(execute('compare.mjs'))
    check(JSON.stringify(comparison)===JSON.stringify(read('comparison.json')),'provider drift')
    write('providers.json',comparison)
    const outcomes=read('outcomes.json')
    const ballot=outcomes['CB-004']
    const vote=history.runs.find(r=>r.benchmark==='CB-004')
    check(ballot.archiveElectionMatched&&[ballot.archiveBallotCount,ballot.archivedVoted,ballot.matchingVoterDocuments,ballot.matchingBallotDocuments,ballot.createdInWindow].every(n=>n===vote.linkedVoteTasks),'ballot count drift')
    write('outcomes.json',outcomes)
    summary.historical=history.runs.map(r=>({id:r.benchmark,internal:r.internal,invocationDelta:r.invocationDelta}))
    summary.archivedBallots=ballot.createdInWindow
    summary.historicalRegistrations=outcomes['CB-003'].verifiedRegistrations
    stage='registration'
    const result=await register(plan,adapter,record,runId)
    const sizes=adapter.listSizes()
    check(sizes.length===plan.batches&&sizes.every((x,i)=>x===i*plan.batchSize),'registration list drift')
    summary.listSizes=sizes
    summary.documentsEnumerated=sizes.reduce((a,b)=>a+b,0)
    write('batch-sizing.json',await sweep())
    stage='exceptions'
    const cases=runOffline()
    check(cases.length===50&&cases.every(x=>x.passed),'failed exception contract')
    write('exceptions.json',cases)
    summary.exceptionChecks=cases.length
    stage='closure'
    const {c,deps}=fixture()
    const result6=await closure(c,deps)
    check(!result6.error&&Object.values(result6.checks).filter(Boolean).length===6,'closure failed')
    write('closure.json',{synthetic:true,checks:result6.checks})
    summary.closureChecks=6
    summary.registered=result.registered
    summary.status='complete'
  }catch{
    summary.failedStage=stage
  }
  summary.finished=new Date().toISOString()
  record({event:summary.status})
  write('summary.json',summary)
  write('manifest.json',{runId,status:summary.status,files:hashes(dir)})
  return verify(dir)
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [, ,mode,path,config]=process.argv
 check(path&&['run','verify'].includes(mode),'Use run OUTPUT [PLAN] or verify OUTPUT')
 const result=mode==='verify'?verify(path):await run(path,read(config??join(root,'registration.json')))
 console.log(JSON.stringify(result,null,2))
 if(result.status!=='complete')process.exitCode=1
}
