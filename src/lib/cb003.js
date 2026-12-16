// Test-only registration orchestration. Commit the receipt and voters together.
import {authorizeRegistrationAction} from './election-management.js'
import {currentCostMeter} from './read-telemetry.js'
const idPattern=/^[a-f0-9]{32}$/
function guard(ok,code){
  if(!ok)throw Object.assign(new Error(code),{cb003:code})
}
export function enabled(env){
  return env.CB003_TEST_ELECTION && /^[a-zA-Z0-9]{10}$/.test(env.CB003_TEST_ELECTION)
    && env.FIREBASE_PROJECT_ID==='e-boto-tcihs-630f1'
    && String(env.FIREBASE_DATABASE_URL).replace(/\/$/,'')==='https://e-boto-tcihs-630f1-default-rtdb.asia-southeast1.firebasedatabase.app'
}
function validate(p){
  guard(p && typeof p.run==='string' && idPattern.test(p.run),'INVALID_RUN')
  guard([p.base,p.revision,p.version,p.size,p.batches,p.n].every(Number.isSafeInteger)
    && p.base>=0 && p.revision>=0 && p.version>=1 && p.size>=1 && p.size<=50
    && p.batches>=1 && p.batches<=10 && p.size*p.batches<=250
    && p.n>=1 && p.n<=p.batches,'INVALID_PLAN')
}
function path(p,n=p.n){return 'admin_audit/cb003_'+p.run+'_'+n}
function samePlan(a,b){
  return ['electionId','version','revision','base','run','size','batches'].every(k=>a[k]===b[k])
}
function receipt(doc,p,n){
  guard(doc?.action==='CB003_ADDED'&&samePlan(doc,p)&&doc.n===n&&doc.added===p.size&&doc.updated===0,'RECEIPT_MISMATCH')
  return {n,added:doc.added,updated:0,at:doc.createdAtMs,eventId:doc.eventId}
}
export async function execute(env,op,p,io){
  guard(enabled(env),'DISABLED')
  if(op!=='preview'){
    validate(p)
    guard(p.electionId===env.CB003_TEST_ELECTION,'WRONG_ELECTION')
    if(op==='receipt'){
      const doc=await io.get(path(p))
      guard(doc,'NO_RECEIPT')
      return receipt(doc,p,p.n)
    }
    guard(op==='batch','INVALID_OPERATION')
  }
  const scope=await io.scope()
  guard(scope.electionId===env.CB003_TEST_ELECTION && scope.isMockElection===true && scope.isLive===false,'MOCK_REQUIRED')
  const control=await io.control(scope)
  guard(['SETUP','PAUSED'].includes(control.mode),'NOT_SETUP')
  const config=await io.config(scope)
  const reg=authorizeRegistrationAction({config,nowMs:Date.now()})
  guard(reg.allowed&&!reg.overridden,'REGISTRATION_LOCKED')
  const sessions=await io.sessions(scope.electionId)
  guard(sessions===null||(sessions&&typeof sessions==='object'&&Object.keys(sessions).length===0),'SESSION_PRESENT')
  const snap={electionId:scope.electionId,version:config.configVersion,revision:control.revision}
  if(op==='preview'){
    const base=await io.count()
    guard(Number.isSafeInteger(base)&&base>=0,'COUNT_UNAVAILABLE')
    return {...snap,base,serverTimeMs:Date.now()}
  }
  guard(p.version===snap.version && p.revision+p.n-1===snap.revision,'REVISION_CHANGED')
  if(p.n>1)receipt(await io.get(path(p,p.n-1)),p,p.n-1)
  const existing=await io.list()
  guard(existing.length===p.base+(p.n-1)*p.size,'ROSTER_CHANGED')
  const used=new Set(existing.map(v=>String(v.name||'').trim().toUpperCase()))
  const names=Array.from({length:p.size},(_,i)=>('CB003 '+p.run+' '+p.n+' '+(i+1)).toUpperCase())
  guard(!names.some(name=>used.has(name)),'NAME_EXISTS')
  const writes=await io.creates(names)
  guard(writes.length===p.size&&writes.every(w=>w.update?.name?.includes('/documents/voters/')&&w.currentDocument?.exists===false),'CREATE_ONLY')
  const doc={action:'CB003_ADDED',electionId:p.electionId,version:p.version,revision:p.revision,base:p.base,
    run:p.run,size:p.size,batches:p.batches,n:p.n,added:names.length,updated:0,createdAtMs:Date.now(),
    eventId:currentCostMeter()?.eventId??null}
  await io.commit(scope,control,writes,path(p),doc)
  const count=await io.count()
  guard(count===p.base+p.n*p.size,'POST_COMMIT_COUNT')
  const saved=receipt(await io.get(path(p)),p,p.n)
  const m=currentCostMeter()
  return {...saved,total:count,verifiedAtMs:Date.now(),estimatedReads:m?.estimatedReads??null,
    recordedWrites:m?.resources?.firestoreWrites??null,aggregationRequests:m?.aggregationRequests??null}
}
