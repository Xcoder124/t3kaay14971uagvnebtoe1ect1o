import {Hono} from 'hono'
import {randomBytes,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync} from 'node:fs'
import {project,host,isolate} from './isolation.mjs'
import {registerVoterRoutes} from '../../src/routes/voters.js'
import {registerVotingRoutes} from '../../src/routes/voting.js'
import {registerAuthRoutes} from '../../src/routes/auth.js'
import {registerCandidateRoutes} from '../../src/routes/candidates.js'
import {registerQrRoutes,getQrKeyring} from '../../src/routes/qr.js'
import {executeResultOperation} from '../../src/lib/result-operations.js'
import {ensureScheduledClosure,registerSettingsRoutes} from '../../src/routes/settings.js'
import {withReadTelemetry} from '../../src/lib/read-telemetry.js'
import {withOAuthContext,firestoreGet,firestoreCommit,buildSetWrite,firestoreList,rtdbSet,signJwtHS256} from '../../src/lib/firebase.js'
import {hashLVN,hashPasswordPBKDF2,hashCandidateId} from '../../src/lib/crypto.js'
import {candidateVersion} from '../../src/lib/candidate-snapshot.js'
import qr from './client.cjs'
import {evaluate} from '../cost-01/engine/cb005.mjs'
const check=(ok,why)=>{if(!ok)throw Error(why)}
const secret=()=>randomBytes(32).toString('hex')
const [suite,file]=process.argv.slice(2)
check(['CB-004','CB-005','CB-006'].includes(suite)&&file,'suite and new output required')
const k=JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS))
check(k.project_id===project&&k.type==='service_account','wrong project')
const id=secret().slice(0,10)
globalThis.fetch=isolate(id,globalThis.fetch)
const env={FIREBASE_PROJECT_ID:project,FIREBASE_CLIENT_EMAIL:k.client_email,FIREBASE_PRIVATE_KEY:k.private_key,FIREBASE_DATABASE_URL:'https://'+host,
 JWT_SECRET:secret(),LVN_SECRET:secret(),CANDIDATE_SECRET:secret(),VOTE_SIGN_SECRET:secret(),BACKUP_SECRET:secret(),QR_KEY_WRAP_SECRET:secret(),ENABLE_OFFICIAL_QR_RECOVERY:'true',TURNSTILE_SECRET:'1x0000000000000000000000000000000AA'}
const app=new Hono()
for(const register of [registerAuthRoutes,registerVoterRoutes,registerVotingRoutes,registerSettingsRoutes,registerCandidateRoutes,registerQrRoutes])register(app)
const report={suite,id,environment:'local Hono + live Firebase isolated namespace',qualified:false,providerMatched:false,events:[],results:[]}
writeFileSync(file,JSON.stringify(report),{flag:'wx'})
const save=()=>writeFileSync(file,JSON.stringify(report,null,2))
const voters=Array.from({length:6},(_,i)=>({lvn:'999998'+(1000000+i),code:secret().slice(0,12).toUpperCase(),captchaToken:'XXXX.DUMMY.TOKEN.XXXX'}))
const payload={president:[{id:'candidate1',name:'Synthetic A',hash:hashCandidateId(env,'candidate1')}]}
const version=candidateVersion(id,payload)
const now=Date.now()
const scope={electionId:id,configVersion:1,isLive:true,isPaused:false,isQueue:false,isMockElection:false,gradeSessions:{'11':true},activeGrade:'11',votingTimeLimitMinutes:10,schedule:{voting:{opensAtMs:now-60000,closesAtMs:now+(suite==='CB-006'?30000:1800000),formallyClosed:false}}}
const create=(path,data)=>buildSetWrite(env,path,data,{merge:false,currentDocument:{exists:false}})
const uid=i=>hashLVN(env,voters[i].lvn)
const seed=async()=>firestoreCommit(env,[...(suite==='CB-006'?[create('candidate_snapshots/'+id+'_'+version,{electionId:id,payload,candidateVersion:version})]:[]),create('aggregates/dashboard',{electionId:id,stats:{total:6,voted:0}}),create('settings/electionStatus',scope),create('election_controls/'+id,{electionId:id,schemaVersion:1,revision:0,mode:'OPEN'}),create('app_config/candidates_static',{electionId:id,payload,candidateVersion:version}),...await Promise.all(voters.map(async(v,i)=>create('voters/'+uid(i),{name:'Fixture '+i,code:await hashPasswordPBKDF2(v.code),grade:'11',section:'COSTTEST',hasVoted:false})))])
let phase='setup'
const sessions={}
async function req(i,path,body,drop=false){
 const pending=[],s=sessions[i]||{},start=Date.now()
 const r=await withReadTelemetry(async m=>{
 const r=await app.request(path,{method:body?'POST':'GET',headers:{'content-type':'application/json',cookie:s.cookie||'','x-csrf-token':s.csrf||''},body:JSON.stringify(body)},env,{waitUntil:p=>pending.push(p)})
 await Promise.all(pending)
 const row={phase,path,status:r.status,ms:Date.now()-start,at:start,reads:m.estimatedReads,writes:m.resources.firestoreWrites||0,rtdb:m.resources.rtdbRequests||0,eventId:m.eventId}
 report.events.push(row);save()
 return r
 })
 if(drop){await r.body?.cancel();return {transportLost:true}}
 const b=await r.json()
 if(path==='/verify'&&r.ok)sessions[i]={cookie:r.headers.get('set-cookie').split(';')[0],csrf:b.csrfToken}
 console.log(phase,path,r.status,b.code||b.errorCode||b.outcome||'')
 return {status:r.status,body:b,version:r.headers.get('x-candidate-version')}
}
const login=i=>req(i,'/verify',voters[i])
const ballot=()=>({selections:{president:payload.president[0].hash},candidateVersion:version,timestamp:Date.now(),nonce:randomUUID()})
const votes=async()=>{const rows=await firestoreList(env,'votes');check(rows.every(r=>r.electionId===id),'scope');return rows}
async function journey(i){
 phase='journey-'+i
 check((await req(i,'/settings')).status===200,'settings')
 const auth=await login(i)
 check(auth.status===200&&auth.body.electionId===id,'login')
 const catalog=await req(i,'/candidates')
 check(catalog.version===version&&catalog.body[0]?.options[0]?.hash===payload.president[0].hash,'catalog')
 check((await req(i,'/vote/status')).body.recorded===false,'initial')
 const result=await req(i,'/vote',ballot())
 check(result.body.success&&result.body.replayed===false,'vote')
 check((await req(i,'/vote/status')).body.recorded===true,'recorded')
 check((await req(i,'/logout',{})).body.success,'logout')
 report.results.push({phase,passed:true});save()
}
async function run(){
 await seed()
 if(suite==='CB-005')check((await getQrKeyring(env).ensureInitialized('fixture')).activeKid,'QR initialization')
 report.started=new Date().toISOString()
 if(suite==='CB-004'){
  for(let i=0;i<5;i++)await journey(i)
  const rows=await votes(),roster=await firestoreList(env,'voters')
  check(rows.length===5&&roster.filter(v=>v.hasVoted&&v.votedElectionId===id).length===5,'independent count')
  report.distinct=5;report.recorded=rows.length
 }else if(suite==='CB-006')await closure()
 else await exceptions()
 report.end=new Date().toISOString();save()
}
withOAuthContext(run).catch(e=>{console.error('STOP',phase,e.status||e.code||e.name,e.stack?.split('\n')[1]?.slice(0,120));process.exitCode=1})
async function exceptions(){
 const setup=async i=>{phase='preparation';check((await login(i)).status===200,'setup login')}
 const scenario=async (name,fn)=>{
  phase=name
  const before=(await votes()).length
  const evidence=await fn()
  const after=(await votes()).length
  const passed=evaluate(name,{...evidence,before,after,scope:id,evidenceScope:id})
  report.results.push({phase,before,after,passed});save()
  check(after-before<=1&&after>=before,'unexpected ballot delta')
 }
 await scenario('EX-01',async()=>({first:await req(0,'/verify',{...voters[0],code:'INVALID'})}))
 await scenario('EX-02',async()=>({first:await req(0,'/verify',{...voters[0],lvn:'9999981000099'})}))
 await setup(0)
 check((await req(0,'/vote',ballot())).body.success,'setup ballot')
 await scenario('EX-03',async()=>({first:await login(0)}))
 await setup(1)
 await rtdbSet(env,'activeSessionsByElection/'+id+'/'+uid(1),{sessionExpiresAtMs:Date.now()-10000})
 await scenario('EX-04',async()=>({first:await req(1,'/vote',ballot())}))
 await setup(2)
 const b=ballot()
 await scenario('EX-05',async()=>({first:await req(2,'/vote',b),second:await req(2,'/vote',b)}))
 await setup(3)
 await scenario('EX-06',async()=>({first:await req(3,'/vote',ballot(),true),recovery:await req(3,'/vote/recovery',{})}))
 await setup(5)
 await scenario('EX-10',async()=>({first:await req(5,'/logout',{}),second:await req(5,'/vote/status')}))
 phase='preparation'
 const csrf=secret()
 sessions.fixture={csrf,cookie:'__session='+await signJwtHS256({role:'adviser',uid:'fixture',csrfToken:csrf,jti:secret()},env.JWT_SECRET,600)}
 const processQr=qrPayload=>req('fixture','/admin/recovery/process',{qrPayload})
 await scenario('EX-09',async()=>({first:await processQr('invalid-fixture')}))
 await setup(4)
 const client=qr.createRecovery({backend:qr.createMemoryBackend()})
 await client.fetchCredential({apiBase:'',candidateVersion:version,fetch:async(path,opts)=>{
 const r=await req(4,path,JSON.parse(opts.body))
 return Response.json(r.body,{status:r.status})
 }})
 const rec=await client.preserve(ballot().selections)
 const pkg=await client.generate(rec.txId)
 await scenario('EX-07',async()=>({first:await processQr(pkg.text)}))
 check(report.results.at(-1).passed,'QR not confirmed')
 await scenario('EX-08',async()=>({first:await processQr(pkg.text)}))
 report.recorded=(await votes()).length
 check(report.results.length===10&&report.results.every(r=>r.passed)&&report.recorded===4,'incomplete')
}

async function closure(){
 await journey(0)
 report.results=[]
 phase='preparation'
 check((await login(1)).status===200,'login')
 const csrf=secret()
 sessions.fixture={csrf,cookie:'__session='+await signJwtHS256({role:'superadmin',uid:'fixture',csrfToken:csrf,jti:secret()},env.JWT_SECRET,600)}
 const control=()=>firestoreGet(env,'election_controls/'+id)
 const deadline=report.deadline=scope.schedule.voting.closesAtMs
 check((await votes()).length===1&&(await control()).mode==='OPEN'&&Date.now()<deadline,'before')
 const pass=ok=>{check(ok,phase);report.results.push({phase,passed:true});save()}
 const meter=(path,fn)=>withReadTelemetry(async m=>{
  const at=Date.now(),result=await fn()
  report.events.push({phase,path,at,ms:Date.now()-at,eventId:m.eventId,reads:m.estimatedReads,writes:m.resources.firestoreWrites||0,rtdb:m.resources.rtdbRequests||0,status:200})
  save()
  return result
 })
 phase='CL-01'
 await new Promise(resolve=>setTimeout(resolve,deadline-Date.now()+1200))
 await meter('ensureScheduledClosure',()=>ensureScheduledClosure(env,null,{expectedElectionId:id}))
 const s=await firestoreGet(env,'settings/electionStatus'),v=s.schedule.voting
 pass(s.electionId===id&&s.isLive===false&&v.formallyClosed===true&&v.autoClosureCommitted===true&&v.closesAtMs===deadline&&(await control()).mode==='CLOSED')
 phase='CL-02'
 const rejected=await req(1,'/vote',ballot())
 pass(rejected.status===409&&rejected.body.code==='ELECTION_CONTROL_UNAVAILABLE'&&(await votes()).length===1)
 phase='internal-retally'
 const t=await meter('retally',()=>executeResultOperation(env,{operation:'retally',body:{electionId:id,confirmation:'RE-TALLY RESULTS'},actor:'fixture'}))
 const d=await firestoreGet(env,'aggregates/dashboard')
 pass(t.success&&t.publication===false&&d.electionId===id&&d.stats.voted===1&&!await firestoreGet(env,'published_results/'+id))
 phase='CL-04'
 const a=(await req('fixture','/admin/verify-chain')).body
 pass(a.valid&&a.scopeComplete&&a.totalVotes===1)
 phase='CL-05'
 const i=(await req('fixture','/admin/integrity-check',{})).body
 pass(i.electionId===id&&i.status==='MATCH'&&i.snapshotComplete&&i.verificationComplete&&i.chain.status==='MATCH'&&i.chain.totalVotes===1&&i.tally.status==='MATCH'&&i.tally.countedBallots===1&&i.reconciliation.countsMatch&&i.reconciliation.activeBallots===1&&i.reconciliation.aggregateVoted===1&&(await votes()).length===1)
 report.distinct=report.recorded=1
}
