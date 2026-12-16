import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,appendFileSync,readFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {run,verify} from './run.mjs'
import {local,register,counts,validatePlan} from './registration.mjs'
import {sweep} from './sweep.mjs'
const plan={batches:2,batchSize:3,grade:'11',section:'COSTTEST'}
const out=()=>join(mkdtempSync(join(tmpdir(),'cost-')),'run')
const execute=a=>register(plan,a,()=>{})
for(const [field,value] of [['batchSize',399],['batches',0],['batchSize',2.5],['grade','5'],['section','REAL'],['url','https://example.com']]){
 test('reject '+field+' '+value,()=>assert.throws(()=>validatePlan({...plan,[field]:value})))
}
test('route rejects expired registration',async()=>assert.rejects(execute(local({deadlineMs:1})),/rejected/))
test('open election rejected',async()=>assert.rejects(execute(local({mode:'OPEN'})),/isolated/))
test('updates kept separate from adds',async()=>{
 const a=local(),b={names:['TEST ONE'],grade:'11',section:'COSTTEST'}
 assert.equal(counts(await a.submit(b)).added,1)
 assert.equal(counts(await a.submit(b)).updated,1)
 await assert.rejects(execute(a),/empty/)
})
test('inconsistent counts',()=>assert.throws(()=>counts({success:true,message:'Processed 5. Promoted/Updated: 1, New: 5'})))
test('audit disagreement',async()=>assert.rejects(execute({...local(),audit:()=>({added:2,updated:0,count:1})}),/audit/))
test('scope drift',async()=>{
 const a=local(),inspect=a.inspect
 a.inspect=()=>({...inspect(),scope:inspect().total?'other':'local'})
 await assert.rejects(execute(a),/scope/)
})
test('partial outcome retained without a final count or retry',async()=>{
 const a=local(),submit=a.submit,d=out()
 let calls=0
 a.submit=async b=>{const result=await submit(b);if(++calls===2)throw Error('PRIVATE');return result}
 const r=await run(d,plan,a)
 assert.equal(r.status,'failed')
 assert.equal(r.registered,null)
 assert.equal(calls,2)
 const journal=readFileSync(join(d,'journal.jsonl'),'utf8')
 assert.equal(journal.match(/"verified"/g).length,1)
 assert.equal(journal.match(/"intent"/g).length,2)
 assert(!journal.includes('PRIVATE'))
})
test('complete run, replay, redaction, overwrite protection and tamper detection',async()=>{
 const d=out()
 const r=await run(d,plan)
 assert.equal(r.registered,6)
 assert.equal(r.historicalRegistrations,null)
 assert.equal(r.archivedBallots,50)
 assert.equal(r.qualified,false)
 assert.deepEqual(verify(d),r)
 for(const f of readdirSync(d))assert.doesNotMatch(readFileSync(join(d,f),'utf8'),/local-only|accessCode|PRIVATE KEY|__session=/)
 await assert.rejects(run(d,plan),/EEXIST/)
 appendFileSync(join(d,'journal.jsonl'),' ')
 assert.throws(()=>verify(d),/manifest/)
})
test('batch sizing isolates list work',async()=>assert.deepEqual((await sweep()).rows.map(x=>x.documentsEnumerated),[1125,500,125,0]))
test('starting roster excluded from trial counts',async()=>{
 const a=local(),inspect=a.inspect
 a.expectedRoster=51
 a.inspect=()=>({...inspect(),total:51+inspect().total})
 const result=await execute(a)
 assert.equal(result.batches.at(-1).roster,57)
 assert.equal(result.registered,6)
})
