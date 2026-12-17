import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {enabled} from '../../src/lib/cb003.js'
import {buildBaselineCommit,loadBaselineSnapshot,newElectionId} from '../../src/lib/election-baseline.js'
import {firestoreCommit,firestoreDocName,firestoreGet,rtdbGet} from '../../src/lib/firebase.js'

function check(ok,code){if(!ok)throw Object.assign(new Error(code),{reason:code})}
export function planEmptyTest(env,s,sessions,total,actor){
  const id=env.CB003_TEST_ELECTION
  check(enabled(env)&&s.scope.electionId===id,'TEST_SCOPE')
  check(sessions===null||(sessions&&typeof sessions==='object'&&!Object.keys(sessions).length),'SESSION_PRESENT')
  check(Number.isSafeInteger(total)&&total>0&&s.voters.length===total&&s.aggregate?.stats?.total===total,'ROSTER_CHANGED')
  check(s.aggregate.electionId===id&&s.aggregate.stats.voted===0&&!s.records.some(r=>r.electionId===id)
    &&!s.voters.some(v=>v.votedElectionId===id)&&!s.heads.some(h=>h.electionId===id&&h.count!==0),'NONEMPTY')
  const p=buildBaselineCommit(env,s,{electionId:id,confirmation:'START NEW ELECTION',actor,nextId:newElectionId()})
  const guard=(path,currentDocument)=>({verify:firestoreDocName(env,path),currentDocument})
  p.writes.push(guard('published_results/'+id,{exists:false}))
  for(const v of s.voters){
    check(v._updateTime&& !v._docId.includes('/'),'ROSTER_VERSION')
    p.writes.push(guard('voters/'+v._docId,{updateTime:v._updateTime}))
  }
  check(p.writes.length<=400&&p.previousBallots===0,'ATOMIC_LIMIT')
  return p
}
async function main(){
  const [id,count,flag]=process.argv.slice(2)
  check(!flag||flag==='--commit-empty-test','BAD_FLAG')
  const k=JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS))
  const env={FIREBASE_PROJECT_ID:k.project_id,FIREBASE_CLIENT_EMAIL:k.client_email,FIREBASE_PRIVATE_KEY:k.private_key,
    FIREBASE_DATABASE_URL:'https://e-boto-tcihs-630f1-default-rtdb.asia-southeast1.firebasedatabase.app',CB003_TEST_ELECTION:id}
  check(enabled(env)&&k.type==='service_account'&&k.client_email.endsWith('@'+k.project_id+'.iam.gserviceaccount.com'),'TEST_SCOPE')
  const s=await loadBaselineSnapshot(env,id)
  check(await firestoreGet(env,'published_results/'+id)===null,'PUBLISHED')
  const sessions=await rtdbGet(env,'activeSessionsByElection/'+id)
  const p=planEmptyTest(env,s,sessions,Number(count),k.client_email)
  console.log({registered:p.registered,ballots:p.previousBallots,operations:p.writes.length})
  if(!flag)return
  const {repairLifecycleProjection}=await import("../../src/routes/settings.js")
  console.log('Planned successor',p.nextId)
  await firestoreCommit(env,p.writes)
  const n=await loadBaselineSnapshot(env,p.nextId)
  const old=await firestoreGet(env,'election_baseline_archives/'+id)
  const same=(a,b)=>a.length===b.length&&a.every(v=>b.some(w=>w._docId===v._docId&&w._updateTime===v._updateTime))
  check(old?.nextElectionId===p.nextId&&old.previousBallotCount===0&&n.control.mode==='SETUP'&&n.scope.isLive===false&&n.aggregate.stats.total===p.registered&&same(s.voters,n.voters)&&same(s.records,n.records),'POSTCHECK')
  console.log('Archive, roster, ballots and SETUP verified')
  await repairLifecycleProjection(env,n.scope)
  console.log('Projection refreshed')
}
if(import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.reason||e.code||e.status||e.name);process.exitCode=1})
