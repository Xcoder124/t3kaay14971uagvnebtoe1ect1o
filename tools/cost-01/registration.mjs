import {add} from './engine/registration-handler.mjs'
import {randomUUID} from 'node:crypto'

export function check(ok,message){
  if(!ok)throw Error(message)
}
export function validatePlan(p){
  check(p && Object.keys(p).sort().join(',')==='batchSize,batches,grade,section','plan fields')
  check(Number.isSafeInteger(p.batches)&&p.batches>0&&p.batches<=20,'batch count')
  check(Number.isSafeInteger(p.batchSize)&&p.batchSize>0&&p.batchSize<=398,'batch size')
  check(p.batches*p.batchSize<=1000,'trial size')
  check(typeof p.grade==='string'&&/^(7|8|9|10|11|12)$/.test(p.grade)&&p.section==='COSTTEST','synthetic cohort')
}
export function counts(response){
  check(response?.success===true,'registration rejected')
  const m=/^Processed (\d+)\. Promoted\/Updated: (\d+), New: (\d+)$/.exec(response.message)
  check(m,'unknown response')
  const [processed,updated,added]=m.slice(1).map(Number)
  check([processed,updated,added].every(Number.isSafeInteger)&&processed===added+updated,'inconsistent counts')
  return {processed,updated,added}
}
export async function register(plan,adapter,record,runId=randomUUID()){
  validatePlan(plan)
  const start=await adapter.inspect()
  const initialRoster=adapter.expectedRoster??0
  check(Number.isSafeInteger(initialRoster)&&initialRoster>=0&&start.isolated===true&&start.active===false&&start.total===initialRoster&&start.scope,'expected empty or confirmed isolated test roster')
  const batches=[]
  for(let n=1;n<=plan.batches;n++){
    const names=Array.from({length:plan.batchSize},(_,i)=>'TEST '+runId+' '+n+' '+i)
    const before=initialRoster+(n-1)*names.length
    const started=new Date().toISOString()
    record({event:'intent',n,started,expected:names.length})
    const result=counts(await adapter.submit({grade:plan.grade,section:plan.section,names}))
    record({event:'response',n,...result})
    check(result.processed===names.length&&result.updated===0,'unexpected update or incomplete batch')
    const after=await adapter.inspect()
    check(after.scope===start.scope&&after.active===false&&after.isolated===true,'scope changed')
    check(after.total===before+result.added,'roster drift')
    const audit=await adapter.audit(n)
    check(audit?.added===result.added&&audit.updated===result.updated&&audit.count===n,'audit mismatch')
    const batch={n,...result,started,finished:new Date().toISOString(),roster:after.total}
    batches.push(batch)
    record({event:'verified',...batch})
  }
  return {batches,initialRoster,registered:batches.at(-1).roster-initialRoster}
}

// In-memory infrastructure substitutes. No credentials, network, or external writes.
export function local({mode='SETUP',deadlineMs=null}={}){
  const roster=new Map(),audits=[],lists=[]
  let serial=1000000
  const scope='local-test'
  const deps={
    requireElectionScope:()=>({electionId:scope}),readElectionControl:()=>({mode}),
    getUnifiedConfig:()=>({schedule:{registration:{deadlineMs}}}),
    getOrGenerateCode:(_,type)=>type==='grade_prefix'?'111':{prefix:'222',access_code:'local-only'},
    firestoreList:()=>{lists.push(roster.size);return [...roster.values()]},
    hashPasswordPBKDF2:()=>'',encryptAccessCode:()=>'',encryptLVN:()=>'',
    crypto:{randomInt:()=>serial++},hashLVN:(_,s)=>s,
    buildSetWrite:(_,path,doc,options)=>({id:path.split('/')[1],doc,options}),
    commitAdministrativeMutation:(_,s,c,writes)=>{
      check(writes.length<=398&&new Set(writes.map(x=>x.id)).size===writes.length,'invalid commit')
      for(const w of writes){
        const guard=w.options.currentDocument
        check(guard.exists===false?!roster.has(w.id):guard.updateTime===roster.get(w.id)?._updateTime,'precondition')
      }
      for(const w of writes)roster.set(w.id,{...roster.get(w.id),...w.doc,_docId:w.id,_updateTime:String(serial++)})
    },
    logAdminAction:(_,action,{added,updated})=>{if(action==='VOTERS_UPSERT')audits.push({added,updated})},
    invalidate:()=>{}
  }
  return {
    inspect:()=>({scope,isolated:true,active:mode==='OPEN',total:roster.size}),
    submit:body=>add({env:{},req:{json:async()=>body},json:obj=>obj},deps),
    audit:n=>({...audits[n-1],count:audits.length}),
    listSizes:()=>[...lists]
  }
}
