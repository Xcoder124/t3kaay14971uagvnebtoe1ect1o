import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {audit,daily} from './verify.mjs'
import {compare} from './compare.mjs'
import {sanitize} from './cloudflare.mjs'
const read=p=>JSON.parse(readFileSync(p))
const {runs,background}=read('verified.json')
const p=read('evidence/CB-004.json')
const r=runs[3]
test('observed vote links',()=>assert.equal(r.linkedVoteTasks,50))
test('recovered roster',()=>assert.equal(runs[2].breakdown.find(x=>x.route==='GET /admin/voters').reads,1260))
test('recovered imports',()=>assert.equal(runs[2].breakdown.find(x=>x.route==='POST /admin/voters/add').reads,531))
test('fixed routes only',()=>{
 const base={event:'firestore_read_meter',schemaVersion:2,eventId:'id',startedAt:r.window.start,status:200,durationMs:1,estimatedReads:0}
 for(const route of ['/admin/voters','/admin/voters/add','/admin/voters/private']){
   assert.equal(sanitize({...base,route}).route,route.endsWith('private')?'[unclassified]':route)
 }
})
test('raw deltas',()=>assert.deepEqual(runs.map(x=>x.invocationDelta),[0,0,1,1]))
test('scope change',()=>assert.throws(()=>compare(r,p,'other')))
test('wrong time',()=>assert.throws(()=>compare(r,{...p,start:p.end},p.scopeHash)))
test('wrong artifact',()=>assert.throws(()=>compare(r,{...p,artifact:'wrong'},p.scopeHash)))
test('missing storage is unknown',()=>assert.equal(compare(r,p,p.scopeHash).find(x=>x.metric==='rtdb.storageBytes').delta,null))
test('no auto qualification',()=>assert(compare(r,p,p.scopeHash).every(x=>!x.qualified)))
test('daily exceptions',()=>assert.deepEqual(background.slots.filter(x=>x.internal!==3).map(x=>x.utc),['2026-12-15T03:00:00.000Z']))
test('daily delta',()=>assert.equal(background.delta,98))
test('empty archive rejected',()=>assert.throws(()=>daily([],read('evidence/day.json'))))
test('duplicate event',()=>{
 const x={startedAt:r.window.start,eventId:'a',status:200,versionHash:'a'.repeat(64),estimatedReads:1}
 assert.throws(()=>audit(r,p,[x,x]),/repeated/)
})
test('end exclusive',()=>assert.throws(()=>audit(r,p,[{startedAt:r.window.end}]),/outside/))
test('CB-004 provider split',()=>{
 const x=compare(r,p,p.scopeHash).find(x=>x.metric==='firestore.writes')
 assert.equal(x.operations.CREATE+x.operations.UPDATE,250)
 assert.equal(x.operations.UPDATE_NOOP,150)
 assert.equal(x.provider,400)
})
test('operation drift rejected',()=>{
 const q=structuredClone(p)
 q.rows['firestore.writes'].operations.UPDATE_NOOP=0
 assert.throws(()=>compare(r,q,p.scopeHash))
})
test('RTDB crossing boundary is excluded',()=>{
 const x=read('evidence/CB-002.json').rows['rtdb.downloadBytes']
 assert.equal(x.value,null)
 assert.equal(x.status,'boundary-overlap')
})
