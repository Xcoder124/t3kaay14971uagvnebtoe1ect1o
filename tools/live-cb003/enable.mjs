import fs from 'node:fs'
const {CF_ACCOUNT_ID:accountId,CF_WORKER_NAME:worker,CF_API_TOKEN:rawToken}=process.env
const token=rawToken?.trim().replace(/^Bearer +/i,"")
if(!/^[a-f0-9]{32}$/.test(accountId)||!token||worker!=='t3kaay14971uagvnebtoe1ect1o')throw Error('Missing secrets or unexpected Worker')
const prefix='https://api.cloudflare.com/client/v4/accounts/'+accountId
const url=prefix+'/workers/scripts/'+worker
async function read(endpoint){
const r=await fetch(url+endpoint,{headers:{Authorization:'Bearer '+token},redirect:'error'})
if(!r.ok){
 const errors=(await r.json().catch(()=>({}))).errors??[]
 console.log('Worker lookup',endpoint,r.status,errors.map(e=>Number(e.code)))
 if([401,403].includes(r.status)){
  for(const base of ['https://api.cloudflare.com/client/v4/user',prefix]){
   const verify=await fetch(base+'/tokens/verify',{headers:{Authorization:'Bearer '+token},redirect:'error'})
   const result=await verify.json().catch(()=>({}))
   console.log(base===prefix?'Account token':'User token',verify.status,result.result?.status==='active'?'active':'unconfirmed')
   if(result.result?.status==='active')break
  }
 }
 throw Error('Worker lookup failed')
}
return (await r.json()).result}
const pages=await fetch(prefix+'/pages/projects/e-boto',{headers:{Authorization:'Bearer '+token},redirect:'error'})
console.log('Pages project lookup HTTP',pages.status)
if(pages.ok){
 const p=(await pages.json()).result
 if(p.deployment_configs?.production?.services?.EBOTO_BACKEND?.service!==worker)throw Error('Backend mismatch')
 if(p.name!=='e-boto'||p.subdomain!=='e-boto.pages.dev')throw Error('Unexpected Pages project')
 console.log('Pages build source',p.source?.type??'direct upload','backend matches',p.deployment_configs?.production?.services?.EBOTO_BACKEND?.service===worker)
}
const s=await read('/settings')
const live=(await read('/deployments')).deployments[0]
if(s.bindings.some(b=>b.name==="CB003_TEST_ELECTION")||live.versions.length!==1||!live.created_on.startsWith('2026-12-14T19:00:38')||s.bindings.find(x=>x.name==='FIREBASE_PROJECT_ID')?.text!=='e-boto-tcihs-630f1')throw Error('scope changed')
const form=new FormData()
const meta={main_module:'worker.mjs',compatibility_date:s.compatibility_date,compatibility_flags:s.compatibility_flags,bindings:s.bindings.map(({name})=>({name,type:'inherit'})),annotations:{'workers/message':'Live CB-003 test admin — 4J6LU4uHIj only'}}
meta.bindings.push({type:'plain_text',name:'CB003_TEST_ELECTION',text:'4J6LU4uHIj'})
form.append('metadata',JSON.stringify(meta))
form.append('worker.mjs',new Blob([fs.readFileSync('cb003-worker.mjs')],{type:'application/javascript+module'}),'worker.mjs')
const res=await fetch(url+'/versions',{method:'POST',headers:{Authorization:'Bearer '+token},body:form,redirect:'error'})
const data=await res.json()
console.log('Stage HTTP',res.status,'codes',data.errors?.map(e=>e.code))
if(!res.ok||!data.success||!data.result?.id)throw Error('Staging failed')
console.log('Inactive version',data.result.id)
if((await read('/deployments')).deployments[0].id!==live.id)throw Error('Deployment changed during staging')
if(!pages.ok)throw Error('Pages lookup failed')
const id=data.result.id
console.log('Restore version',live.versions[0].version_id)
const deploy=await fetch(url+'/deployments',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'error',body:JSON.stringify({strategy:'percentage',versions:[{version_id:id,percentage:100}]})})
if(!deploy.ok)throw Error('Deployment HTTP '+deploy.status)
const active=(await read('/deployments')).deployments[0]
if(active.versions.length!==1||active.versions[0].version_id!==id)throw Error('Check deployment state')
console.log('Activated',id)
