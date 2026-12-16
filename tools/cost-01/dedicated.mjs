import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,mkdirSync,appendFileSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {check,register,validatePlan} from './registration.mjs'
const hash=x=>createHash('sha256').update(x).digest('hex')
export function dedicated(c,session,token,fetcher=fetch){
  check(c.environment==='dedicated-test'&&c.syntheticOnly===true,'test only')
  check(typeof c.base==="string"&&typeof c.projectId==="string","target required")
  const pinned=hash(c.base+"|"+c.projectId)==="e0bee4a981e3ba93dbea7e2bef499e913f8344bef766d43914764585f2c88ec3"
  if(!pinned){
  check(/^https:\/\/[a-z0-9-]+-test\.[a-z0-9-]+\.workers\.dev$/.test(c.base),'dedicated worker required')
  check(/^[a-z][a-z0-9-]{1,24}-test$/.test(c.projectId),'dedicated project required')
  }
  const expected=c.expectedRoster??0
  check(Number.isSafeInteger(expected)&&expected>=0,"invalid starting count")
  if(expected>0)check(c.confirmExistingRoster===c.electionId+"/"+expected,"confirm existing roster")
  check(/^[a-zA-Z0-9]{10}$/.test(c.electionId)&&Number.isSafeInteger(c.configVersion)&&c.configVersion>0,'election scope')
  check(c.confirmRegistration===c.projectId+'/'+c.electionId,'confirmation required')
  check(session&&token&&!/[;\s]/.test(session),'test credentials missing')
  let csrf,serverStart,initialVersion
  async function request(url,headers,body){
    const response=await fetcher(url,{method:body?'POST':'GET',headers,body:body&&JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000)})
    check(response.status===200,'request failed')
    return response.json()
  }
  const worker=(path,body)=>request(c.base+path,{'content-type':'application/json',cookie:'__session='+session,...(body?{'x-csrf-token':csrf}:{})},body)
  async function state(){
    const project=await request(c.base+'/api/firebase-config',{})
    check(project.projectId===c.projectId,'project mismatch')
    if(!csrf){
      const admin=await worker('/admin/verify')
      check(admin.success&&typeof admin.csrfToken==='string'&&admin.csrfToken,'admin verification')
      csrf=admin.csrfToken
    }
    const s=await worker('/admin/election/state')
    const op=s.config?.operational
    check(s.success===true&&s.config.electionId===c.electionId&&s.config.configVersion===c.configVersion&&
      op?.isLive===false&&op.isMockElection===true&&s.activeSessionCount===0&&Number.isSafeInteger(s.serverTimeMs),'unsafe election')
    serverStart??=s.serverTimeMs
  }
  async function audits(){
    const q={from:[{collectionId:'admin_audit'}],select:{fields:['action','meta.added','meta.updated','createdAtMs'].map(fieldPath=>({fieldPath}))},
      where:{fieldFilter:{field:{fieldPath:'createdAtMs'},op:'GREATER_THAN_OR_EQUAL',value:{integerValue:String(serverStart)}}},limit:21}
    const rows=await request('https://firestore.googleapis.com/v1/projects/'+c.projectId+'/databases/(default)/documents:runQuery',
      {authorization:'Bearer '+token,'content-type':'application/json'},{structuredQuery:q})
    const docs=rows.filter(x=>x.document).map(x=>x.document.fields)
    check(docs.every(f=>f.action?.stringValue==='VOTERS_UPSERT'),'other admin activity')
    return docs
  }
  const seen=new Set()
  return {
    expectedRoster:expected,
    inspect:async()=>{
      await state()
      const r=await worker('/admin/voters?refresh=1&limit=1')
      check(r.electionId===c.electionId&&Number.isSafeInteger(r.pagination?.total),'unknown roster')
      if(!initialVersion){
        check((await audits()).length===0,'prior audit')
        initialVersion=true
      }
      return {scope:c.electionId,isolated:true,active:false,total:r.pagination.total}
    },
    submit:async body=>{await state();return worker('/admin/voters/add',body)},
    audit:async n=>{
      const rows=await audits()
      check(rows.length===n,'missing or extra audits')
      const times=rows.map(f=>f.createdAtMs?.integerValue)
      check(times.every(t=>t&&Number(t)>=serverStart)&&new Set(times).size===n&&[...seen].every(t=>times.includes(t)),'audit sequence')
      const i=times.findIndex(t=>!seen.has(t))
      seen.add(times[i])
      const fields=rows[i].meta?.mapValue?.fields
      return {added:Number(fields?.added?.integerValue),updated:Number(fields?.updated?.integerValue),count:n}
    }
  }
}
export async function trial(c,dir,session,token,fetcher=fetch){
  validatePlan(c.plan)
  const adapter=dedicated(c,session,token,fetcher)
  mkdirSync(dir,{mode:0o700})
  const runId=randomUUID(),path=join(dir,'events.jsonl')
  const log=obj=>appendFileSync(path,JSON.stringify({...obj,runId})+'\n',{mode:0o600,flush:true})
  const summary={runId,benchmark:'CB-003',plan:c.plan,scopeHash:hash(JSON.stringify([c.projectId,c.base,c.electionId,c.configVersion])),
    qualified:false,providerMatched:false,registered:null,status:'incomplete',start:new Date().toISOString()}
  log({event:'begin',start:summary.start})
  try{
    const result=await register(c.plan,adapter,log,runId)
    summary.initialRoster=result.initialRoster
    summary.finalRoster=result.batches.at(-1).roster
    summary.registered=result.registered
    summary.status='counts-checked'
  }catch{log({event:'stopped-review-before-retrying'})}
  summary.end=new Date().toISOString()
  summary.eventsSha256=hash(readFileSync(path))
  writeFileSync(join(dir,'result.json'),JSON.stringify(summary,null,2),{flag:'wx',mode:0o600,flush:true})
  return summary
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  const [, ,cfg,dir,flag]=process.argv
  check(flag==='--register-synthetic','explicit opt in')
  const c=JSON.parse(readFileSync(cfg))
  const token=execFileSync('gcloud',['auth','print-access-token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
  const result=await trial(c,dir,process.env.EBOTO_TEST_SESSION,token)
  console.log(result.status)
  if(result.status!=='counts-checked')process.exitCode=2
 }catch{console.error('Preflight or local evidence error. Check config and journal before any retry.');process.exitCode=1}
}
