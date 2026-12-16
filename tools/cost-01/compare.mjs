import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {metrics} from './reconcile.mjs'
const read=p=>JSON.parse(readFileSync(p))
export function compare(r,p,scope){
 assert.equal(p.scopeHash,scope,'Provider scope changed')
 assert.equal(r.artifact,p.artifact)
 for(const k of ['start','end'])assert.equal(Date.parse(p[k]),Date.parse(r.window[k]))
 const known={'workers.invocations':r.primary,'firestore.reads':r.internal.reads,'firestore.writes':r.internal.writes}
 return metrics.map(metric=>{
   const x=p.rows[metric]
   const internal=known[metric]??null
   const provider=x.value
   if(provider!==null){
     assert(Number.isFinite(provider)&&provider>=0)
     assert(['measured-zero','provider-reported'].includes(x.status))
     assert.equal(x.status==='measured-zero',provider===0)
     assert.equal(x.aggregation,metric.endsWith('storageBytes')?'end':'sum')
   }
   const operations=x.operations??null
   if(operations){
     assert.equal(metric,'firestore.writes')
     assert(Object.values(operations).every(n=>Number.isSafeInteger(n)&&n>=0))
     assert.equal(Object.values(operations).reduce((a,b)=>a+b,0),provider)
   }
   return {operations,benchmark:r.benchmark,metric,internal,provider,delta:internal==null||provider==null?null:internal-provider,
     coverageComplete:x.coverageComplete??null,samplingPossible:x.samplingPossible??null,
     status:provider==null?x.status:internal==null?'no comparable internal count':x.coverageComplete!==true||x.samplingPossible?'coverage unverified':'scope and attribution review required',
     backgroundAdjustment:null,qualified:false}
 })
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const scope=read('evidence/CB-001.json').scopeHash
 assert(/^[a-f0-9]{64}$/.test(scope))
 const runs=read('verified.json').runs
 const observations=runs.flatMap(r=>compare(r,read((process.argv[2]??'evidence')+'/'+r.benchmark+'.json'),scope))
 console.log(JSON.stringify({observations,missingBenchmarks:['CB-005','CB-006'],qualified:false},null,2))
}
