import {acquire} from './provider.mjs'
import {extend} from './extended.mjs'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
const read=p=>JSON.parse(readFileSync(p))
const {google={},cloudflare={}}=read(process.argv[2])
if(process.env.GOOGLE_OAUTH_ACCESS_TOKEN) google.token=process.env.GOOGLE_OAUTH_ACCESS_TOKEN
const dir=process.argv[3]
mkdirSync(dir,{recursive:true,mode:0o700})
const failed=new Set()
async function guarded(url,opt){
 const u=new URL(url)
 if(!(u.origin==='https://monitoring.googleapis.com' && u.pathname.endsWith('/timeSeries') && !opt.method ||
 u.href==='https://api.cloudflare.com/client/v4/graphql' && opt.method==='POST' && /^\s*query/.test(JSON.parse(opt.body).query))) throw Error('Unexpected request')
 if(failed.has(u.origin)) throw Error('Unavailable')
 try{
 const response=await fetch(u,{...opt,redirect:'error'})
 if([401,403].includes(response.status)){failed.add(u.origin);console.error(u.hostname,response.status)}
 return response
 }catch(err){failed.add(u.origin);console.error(u.hostname,err.cause?.code??'unavailable');throw err}
}
for(const row of read('recovered.json').filter(r=>r.matchesSummary)){
 const c={google,cloudflare:{...cloudflare,telemetryToken:undefined},...row.window}
 const e=await acquire(c,guarded)
 if(!failed.has('https://api.cloudflare.com'))await extend(c,e,guarded)
 const scopeHash=createHash('sha256').update(JSON.stringify([google?.projectId,cloudflare?.accountId,cloudflare?.worker])).digest('hex')
 const rows=Object.fromEntries(Object.entries(e.rows).map(([k,{value,status,coverageComplete,aggregation,samplingPossible}])=>[k,{value,status,coverageComplete,aggregation,samplingPossible}]))
 if(['workers.invocations','firestore.reads'].some(m=>rows[m].value==null))process.exitCode=2
 console.log(row.benchmark,rows['firestore.reads'].status,rows['workers.invocations'].status)
 writeFileSync(dir+'/'+row.benchmark+'.json',JSON.stringify({artifact:row.artifact,start:e.start,end:e.end,scopeHash,rows},null,2),{flag:'wx',mode:0o600})
}
