import test from 'node:test'
import assert from 'node:assert/strict'
import {project,host,isolate} from './isolation.mjs'
const id='abcde12345',prefix='/cost_trials/'+id+'/'
const db='projects/'+project+'/databases/(default)/documents'
const url='https://firestore.googleapis.com/v1/'+db
const f=isolate(id,(u,opt)=>({path:u.pathname,...opt}))
test('trial routes are scoped',async()=>{
 assert.ok((await f(url+'/votes/one')).path.endsWith(prefix+'votes/one'))
 assert.equal((await f('https://'+host+'/state.json')).path,prefix+'state.json')
 assert.throws(()=>isolate('../',()=>{}))
})
test('all atomic operations stay in one test namespace',async()=>{
 const name=db+'/votes/one'
 const writes=[{update:{name}},{transform:{document:name}},{verify:name}]
 const r=await f(url+':commit',{body:JSON.stringify({writes})})
 const [a,b,c]=JSON.parse(r.body).writes
 for(const path of [a.update.name,b.transform.document,c.verify])assert.equal(path,db+prefix+'votes/one')
})
test('reject deletes, unrelated origins, unscoped queries and path escapes',async()=>{
 for(const path of ['https://example.com',url+':runQuery',url+'/../foo'])await assert.rejects(f(path))
 for(const w of [{delete:db+'/votes/one'},{verify:'other'},{verify:db+'/../voters/x'}])await assert.rejects(f(url+':commit',{body:JSON.stringify({writes:[w]})}))
})
test('snapshot read confines request and validates returned document identity',async()=>{
 const name=db+'/settings/electionStatus'
 const send=isolate(id,(u,opt)=>{
  const [scoped]=JSON.parse(opt.body).documents
  assert.equal(scoped,db+prefix+'settings/electionStatus')
  return Response.json([{found:{name:scoped}}])
 })
 const opts={body:JSON.stringify({documents:[name]})}
 assert.equal((await (await send(url+':batchGet',opts)).json())[0].found.name,name)
 await assert.rejects(isolate(id,()=>Response.json([{missing:name}]))(url+':batchGet',opts))
})
test('consume only the temporary versioned QR pointer',async()=>{
 const pointer='/qr_cred_by_election/'+id+'/voters/'+'a'.repeat(64)
 const run=w=>f(url+':commit',{body:JSON.stringify({writes:[w]})})
 const op={delete:db+pointer,currentDocument:{updateTime:'2026-12-17T00:00:00Z'}}
 assert.equal(JSON.parse((await run(op)).body).writes[0].delete,db+prefix.slice(0,-1)+pointer)
 await assert.rejects(run({delete:db+pointer}))
 await assert.rejects(run({...op,delete:db+pointer.replace(id,'fakeid')}))
})
test('historical queries stay inside the fixture',async()=>{
 const opts=from=>({body:JSON.stringify({readTime:'2026-12-17T00:00:00Z',structuredQuery:{from:[from]}})})
 const query=url+':runQuery',ok=opts({collectionId:'votes'})
 const send=isolate(id,u=>{
  assert.equal(u.pathname,'/v1/'+db+prefix.slice(0,-1)+':runQuery')
  return Response.json([{document:{name:db+prefix+'votes/x'}}])
 })
 assert.equal((await (await send(query,ok)).json())[0].document.name,db+'/votes/x')
 await assert.rejects(send(query,opts({collectionId:'votes',allDescendants:true})))
 await assert.rejects(send(query,opts({collectionId:'settings'})))
 await assert.rejects(isolate(id,()=>Response.json([{document:{name:db+'/votes/x'}}]))(query,ok))
})
