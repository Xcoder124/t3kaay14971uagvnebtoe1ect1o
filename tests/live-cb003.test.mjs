import test from 'node:test'
import assert from 'node:assert/strict'
import {execute,enabled} from '../src/lib/cb003.js'
import {withReadTelemetry} from '../src/lib/read-telemetry.js'
const env={CB003_TEST_ELECTION:'abcdefghij',FIREBASE_PROJECT_ID:'e-boto-tcihs-630f1',FIREBASE_DATABASE_URL:'https://e-boto-tcihs-630f1-default-rtdb.asia-southeast1.firebasedatabase.app/'}
const p={run:'a'.repeat(32),electionId:'abcdefghij',version:7,base:51,revision:8,size:50,batches:5,n:1}
function harness(){
  const docs=new Map(),roster=Array.from({length:51},()=>({name:'Existing'}))
  let revision=8
  const io={
    scope:()=>({isLive:false,isMockElection:true,electionId:p.electionId}),
    control:()=>({mode:'SETUP',revision}),
    config:()=>({configVersion:7}),sessions:()=>null,
    get:id=>docs.get(id),count:()=>roster.length,list:()=>roster.slice(),
    creates:names=>names.map(name=>({update:{name:'/documents/voters/'+name},currentDocument:{exists:false}})),
    commit:(_,c,writes,id,doc)=>{
      assert.equal(c.revision,revision)
      assert(!docs.has(id))
      docs.set(id,doc)
      roster.push(...writes.map(w=>({name:w.update.name.split('/').pop()})))
      revision++
    }
  }
  const run=(param=p,op='batch')=>withReadTelemetry(()=>execute(env,op,param,io))
  return {io,run,docs,roster}
}
test('non-empty roster, five batches and receipts',async()=>{
 const {run,docs,roster}=harness()
 assert.equal((await run(null,'preview')).base,51)
 for(let n=1;n<=5;n++){
   const r=await run({...p,n})
   assert.equal(r.total,51+50*n)
   assert.equal(r.updated,0)
   assert(r.eventId)
   assert.equal((await run({...p,n},'receipt')).eventId,r.eventId)
   assert.doesNotMatch(JSON.stringify(r),/Existing|accessCode|lvn/i)
 }
 assert.equal(docs.size,5)
 assert.equal(roster.length,301)
})
test('explicit opt in and exact test project',()=>{
 for(const change of [{CB003_TEST_ELECTION:''},{FIREBASE_PROJECT_ID:'other'},{FIREBASE_DATABASE_URL:'https://other'}])assert(!enabled({...env,...change}))
})
for(const [key,value] of Object.entries({revision:9,base:50,version:8,electionId:'other',run:'../',n:0,size:51,batches:6})){
 test('reject '+key,async()=>{
  const h=harness()
  await assert.rejects(h.run({...p,[key]:value}))
  assert.equal(h.docs.size,0)
 })
}
for(const [name,change] of Object.entries({
 'live':{scope:()=>({electionId:p.electionId,isLive:true,isMockElection:true})},
 'mock off':{scope:()=>({electionId:p.electionId,isLive:false,isMockElection:false})},
 'unknown sessions':{sessions:()=>undefined},
 'session present':{sessions:()=>({test:{}})},
 'closed':{control:()=>({revision:8,mode:'CLOSED'})},
 'deadline':{config:()=>({configVersion:7,schedule:{registration:{deadlineMs:1}}})},
 'invalid write':{creates:()=>[]}
})){
 test(name,async()=>{
  const h=harness()
  Object.assign(h.io,change)
  await assert.rejects(h.run())
  assert.equal(h.docs.size,0)
 })
}
test('ambiguous result recovers receipt without second commit',async()=>{
 const h=harness()
 h.io.count=()=>0
 await assert.rejects(h.run(),/POST_COMMIT/)
 assert.equal((await h.run(p,'receipt')).added,50)
 await assert.rejects(h.run(),/REVISION_CHANGED/)
 assert.equal(h.docs.size,1)
})
test('same-revision concurrent batches cannot both commit',async()=>{
 const h=harness()
 const results=await Promise.allSettled([h.run(),h.run({...p,run:'b'.repeat(32)})])
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
 assert.equal(h.docs.size,1)
})
import {summarize} from '../tools/live-cb003/verify.mjs'
test('export requires a complete ordered trace with unique meter IDs',async()=>{
 const {run}=harness()
 const report={benchmark:'CB-003',plan:{...p,serverTimeMs:Date.now()},events:[],registered:250,pending:null,status:'counts-checked',qualified:false,providerMatched:false}
 for(let n=1;n<=5;n++)report.events.push({...await run({...p,n}),recordedWrites:52})
 assert.equal(summarize(report).final,301)
 assert.throws(()=>summarize({...report,status:'receipt-recovered'}))
 assert.throws(()=>summarize({...report,events:report.events.slice(1)}))
 report.events[4].eventId=report.events[0].eventId
 assert.throws(()=>summarize(report))
})
