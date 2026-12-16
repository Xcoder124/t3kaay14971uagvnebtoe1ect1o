import {acquire} from './provider.mjs'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
const read=p=>JSON.parse(readFileSync(p))
const cfg=read(process.argv[2])
const projectId=cfg.google.projectId
const {accountId,worker}=cfg.cloudflare
const scopeHash=createHash('sha256').update(JSON.stringify([projectId,accountId,worker])).digest('hex')
if(scopeHash!==read('evidence/CB-001.json').scopeHash)throw Error('Unexpected project or worker')
const cli=()=>execFileSync('gcloud',['auth','print-access-token'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
let token=process.argv[4]==='--stdin'?readFileSync(0,'utf8').trim():cli()
if(!token)throw Error('Missing authorization')
const dir=process.argv[3]
mkdirSync(dir,{mode:0o700})
for(const b of read('verified.json').runs){
 const data=read('evidence/'+b.benchmark+'.json')
 let blocked=false
 const e=await acquire({google:{projectId,token},...b.window},async(url,opt)=>{
   if(blocked||url.origin!=='https://monitoring.googleapis.com'||opt.method)throw Error('Blocked')
   let res=await fetch(url,opt)
   if(res.status===401&&process.argv[4]!=='--stdin'){
     token=cli()
     res=await fetch(url,{...opt,headers:{Authorization:'Bearer '+token}})
   }
   if(res.status===401||res.status===403){blocked=true;console.error('Authorization',res.status)}
   if(res.ok){
     const page=await res.clone().json()
     if(page.executionErrors?.length||page.unreachable?.length)throw Error('Partial response')
   }
   return res
 })
 if(blocked)process.exit(2)
 for(const [m,x] of Object.entries(e.rows)){
   if(!/^(firestore|rtdb)\./.test(m))continue
   const {status,value,coverageComplete,aggregation,coverage}=x
   console.log(b.benchmark,m,status,value,coverageComplete)
   if(status==='acquisition-failed')process.exitCode=2
   const pages=e.raw[m]??[]
   const series=pages.flatMap(page=>page.timeSeries??[])
   const row=data.rows[m]={status,value,coverageComplete,aggregation,coverage}
   if(m==='firestore.writes'&&value!=null){
     const operations=Object.create(null)
     for(const s of series){
       const key=s.metric.labels?.op??'unknown'
       for(const point of s.points)operations[key]=(operations[key]??0)+Number(point.value.int64Value)
     }
     row.operations=operations
   }
   if(m==='rtdb.downloadBytes'&&status==='acquisition-failed'){
     const points=series.flatMap(s=>s.points??[])
     const first=Math.min(...points.map(x=>Date.parse(x.interval.startTime)))
     if(first<Date.parse(b.window.start)){
       row.status='boundary-overlap'
       row.firstIntervalStart=new Date(first).toISOString()
       row.unfilteredBytes=points.reduce((n,x)=>n+Number(x.value.int64Value),0)
     }
   }
 }
 writeFileSync(dir+'/'+b.benchmark+'.json',JSON.stringify(data,null,2),{flag:'wx'})
}
