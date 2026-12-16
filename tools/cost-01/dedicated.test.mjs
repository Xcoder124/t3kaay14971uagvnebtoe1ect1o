import test from 'node:test'
import assert from 'node:assert/strict'
import {trial,dedicated} from './dedicated.mjs'
import {mkdtempSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const c={base:'https://bench-test.example.workers.dev',projectId:'abc-test',environment:'dedicated-test',syntheticOnly:true,
 electionId:'0123456789',confirmRegistration:'abc-test/0123456789',configVersion:1,plan:{batches:2,batchSize:2,grade:'11',section:'COSTTEST'}}
const session='local-secret',token='local-google'
for(const [k,v] of Object.entries({environment:'production',base:'https://prod.example.workers.dev',projectId:'production',syntheticOnly:false,confirmRegistration:'',electionId:'bad',configVersion:0})){
 test('reject '+k,()=>assert.throws(()=>dedicated({...c,[k]:v},session,token)))
}
for(const fault of ['none','project','open','missing audit','timeout','roster','other admin']){
 test('dedicated adapter '+fault,async()=>{
  let commits=0
  const dir=join(mkdtempSync(join(tmpdir(),'trial-')),'run')
  const fake=async(url,options)=>{
    assert.equal(options.redirect,'error')
    const u=new URL(url),json=Response.json
    if(u.hostname==='firestore.googleapis.com'){
      assert.equal(options.headers.authorization,'Bearer '+token)
      assert(!options.headers.cookie)
      assert(u.pathname.endsWith(':runQuery'))
      const rows=Array.from({length:commits},(_,i)=>({document:{fields:{action:{stringValue:fault==='other admin'?'OTHER':'VOTERS_UPSERT'},createdAtMs:{integerValue:String(i+11)},meta:{mapValue:{fields:{added:{integerValue:'2'},updated:{integerValue:'0'}}}}}}}))
      return json(fault==='missing audit'?[]:rows)
    }
    assert.equal(u.origin,c.base)
    assert(!options.headers.authorization)
    if(u.pathname==='/api/firebase-config')return json({projectId:fault==='project'?'wrong':c.projectId})
    assert.equal(options.headers.cookie,'__session='+session)
    switch(u.pathname){
      case '/admin/verify':return json({success:true,csrfToken:'csrf'})
      case '/admin/election/state':return json({serverTimeMs:10,success:true,activeSessionCount:0,config:{configVersion:1,electionId:c.electionId,operational:{isMockElection:true,isLive:fault==='open'}}})
      case '/admin/voters':return json({electionId:c.electionId,pagination:{total:commits*2+(fault==='roster'?1:0)}})
      case '/admin/voters/add':
        assert.equal(options.headers['x-csrf-token'],'csrf')
        commits++
        if(fault==='timeout')throw Error('uncertain')
        return json({success:true,message:'Processed 2. Promoted/Updated: 0, New: 2',accessCode:'hidden'})
      default:throw Error('unexpected')
    }
  }
  const result=await trial(c,dir,session,token,fake)
  assert.equal(result.registered,fault==='none'?4:null)
  assert.equal(commits,fault==='none'?2:['project','open','roster'].includes(fault)?0:1)
  for(const f of ['events.jsonl','result.json'])assert.doesNotMatch(readFileSync(join(dir,f),'utf8'),/local-secret|local-google|hidden|csrf|TEST /)
 })
}
test('nonempty roster requires a second explicit confirmation',()=>{
  assert.throws(()=>dedicated({...c,expectedRoster:51},session,token))
  assert.equal(dedicated({...c,expectedRoster:51,confirmExistingRoster:c.electionId+'/51'},session,token).expectedRoster,51)
})
