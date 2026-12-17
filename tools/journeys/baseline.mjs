import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {summarize} from './summarize.mjs'
import {summarize as registration} from '../live-cb003/verify.mjs'
const read=file=>JSON.parse(readFileSync(new URL(file,import.meta.url)))
const historical=read('../cost-01/verified.json').runs.map(({benchmark,window,internal})=>({benchmark,window,internal,confirmedUnits:null}))
assert.deepEqual(historical.map(r=>r.benchmark),['CB-001','CB-002','CB-003','CB-004'])
const journal=read('../live-cb003/evidence/153dee39c97d486f806eb1541e81ebdb.json')
const batch=registration(journal)
const trials=[{...batch,start:journal.started,end:journal.end,environment:'test Worker, batch requests only'}]
for(const suite of ['CB-004','CB-005','CB-006']){
 const r=read('./'+suite+'.json')
 assert.equal(r.suite,suite)
 const phases=summarize(r)
 const excluded=suite==='CB-006'?['journey-0','preparation']:suite==='CB-005'?['preparation']:[]
 const rows=Object.entries(phases).filter(([p])=>!excluded.includes(p)).map(([,row])=>row)
 const totals=Object.fromEntries(['reads','writes','rtdb'].map(key=>[key,rows.reduce((n,row)=>n+row[key],0)]))
 const trial={benchmark:suite,environment:r.environment,start:r.started,end:r.end,phases,excluded,totals,recorded:r.recorded,qualified:false,providerMatched:false}
 if(suite==='CB-004'){
  const mean=totals.reads/rows.length
  trial.perJourney={reads:mean,writes:totals.writes/rows.length,rtdb:totals.rtdb/rows.length,withinRunReadSD:Math.sqrt(rows.reduce((n,row)=>n+(row.reads-mean)**2,0)/(rows.length-1))}
 }
 trials.push(trial)
}
console.log(JSON.stringify({decision:'hold',qualified:false,monetaryBaseline:null,matchedProviderTotals:null,backgroundCorrection:null,
 units:{reads:'estimated Firestore reads',writes:'recorded Firestore writes',rtdb:'RTDB requests'},
 historical,trials},null,2))
