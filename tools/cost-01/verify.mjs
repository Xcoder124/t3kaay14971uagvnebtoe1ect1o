import {readFileSync,writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const read=p=>JSON.parse(readFileSync(p))
const hash=a=>createHash('sha256').update(JSON.stringify(a)).digest('hex')
const sum=a=>a.reduce((x,y)=>x+y,0)
function validate(events,window){
 const ids=new Set()
 for(const x of events){
   assert(Date.parse(x.startedAt)>=Date.parse(window.start)&&Date.parse(x.startedAt)<Date.parse(window.end),'event outside window')
   assert(x.eventId&&!ids.has(x.eventId),'missing or repeated event')
   ids.add(x.eventId)
   assert(/^[a-f0-9]{64}$/.test(x.versionHash),'missing worker version')
   assert(x.status>=200&&x.status<300,'unsuccessful request')
   assert(Number.isSafeInteger(x.estimatedReads)&&x.estimatedReads>=0)
 }
}
export function audit(r,p,events){
 validate(events,r.window)
 assert.equal(p.artifact,r.artifact)
 for(const key of ['start','end'])assert.equal(Date.parse(p[key]),Date.parse(r.window[key]))
 assert.equal(events.length,r.evidence.uniqueMeters)
 const routes={}
 for(const x of events){
   const key=x.method+' '+x.route
   ;(routes[key]??=[]).push(x)
 }
 const writes=events=>events.map(x=>x.resources.firestoreWrites).filter(x=>x!=null)
 const totals=events=>({reads:sum(events.map(x=>x.estimatedReads)),writes:writes(events).length?sum(writes(events)):null})
 const internal=totals(events)
 assert.equal(internal.reads,r.evidence.estimatedReads)
 assert.equal(internal.writes,r.usableRecordedWrites)
 const background=events.filter(x=>x.method==='BACKGROUND')
 const votes=routes['POST /vote']??[]
 if(r.benchmark==='CB-004'){
   assert.equal(votes.length,50)
   assert.equal(background.length,votes.length)
   assert.deepEqual(new Set(background.map(x=>x.parentEventId)),new Set(votes.map(x=>x.eventId)))
 }
 const primary=events.length-background.length
 const observed=p.rows['workers.invocations'].value
 const breakdown=Object.entries(routes).sort().map(([route,group])=>{
   const values=group.map(x=>x.estimatedReads)
   const mean=sum(values)/values.length
   return {route,n:group.length,...totals(group),mean,min:Math.min(...values),max:Math.max(...values),
    sampleSD:values.length>1?Math.sqrt(sum(values.map(v=>(v-mean)**2))/(values.length-1)):null}
 })
 return {benchmark:r.benchmark,artifact:r.artifact,window:r.window,analysisRevision:r.analysisRevision,
   workerVersions:[...new Set(events.map(x=>x.versionHash))],eventDigest:hash(events),primary,
   linkedVoteTasks:votes.length,invocationDelta:observed==null?null:primary-observed,
   internal,breakdown,completedJourneys:null,backgroundAdjustment:null,qualified:false}
}
export function daily(events,d){
 validate(events,d.window)
 const start=Date.parse(d.window.start)
 const slots=Array.from({length:96},(_,i)=>({utc:new Date(start+i*900000).toISOString(),internal:null,provider:null}))
 for(const x of events){
   assert(x.method==='CRON'&&x.route==='_scheduled')
   const slot=slots[Math.floor((Date.parse(x.startedAt)-start)/900000)]
   assert.equal(slot.internal,null)
   slot.internal=x.estimatedReads
 }
 const seen=new Set()
 for(const {end,value} of d.bins){
   const t=Date.parse(end)
   assert(!seen.has(t)&&Number.isSafeInteger(value)&&value>0)
   seen.add(t)
   const s=slots[Math.floor((t-start-1)/900000)]
   s.provider=(s.provider??0)+value
 }
 assert(slots.every(s=>s.internal!=null&&s.provider!=null))
 assert.equal(sum(slots.map(s=>s.provider)),d.value)
 return {versions:[...new Set(events.map(x=>x.versionHash))],digest:hash(events),slots,
   delta:sum(slots.map(s=>s.internal-s.provider)),coverageComplete:d.coverageComplete,qualified:false}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [meters,day,out]=process.argv.slice(2)
 const runs=read('recovered.json').filter(r=>r.matchesSummary).map(r=>audit(r,read('evidence/'+r.benchmark+'.json'),read(meters+'/'+r.benchmark+'.meters.json')))
 assert.equal(new Set(runs.map(r=>r.benchmark)).size,4)
 const background=daily(Array.from({length:24},(_,i)=>read(day+'/'+i+'.meters.json')).flat(),read('evidence/day.json'))
 writeFileSync(out,JSON.stringify({runs,background},null,2),{flag:'wx'})
}
