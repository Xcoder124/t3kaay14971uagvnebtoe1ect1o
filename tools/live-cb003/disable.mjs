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
const live=(await read('/deployments')).deployments[0]
const id='a011fa70-9b3e-4268-b3dd-551353fe388e'
if(live.versions.length!==1||live.versions[0].version_id!=='1b4ef039-56fb-4d6e-ba05-0fe935a60d7a')throw Error('Unexpected active Worker')
const deploy=await fetch(url+'/deployments',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'error',body:JSON.stringify({strategy:'percentage',versions:[{version_id:id,percentage:100}]})})
if(!deploy.ok)throw Error('Deployment HTTP '+deploy.status)
const active=(await read('/deployments')).deployments[0]
if(active.versions.length!==1||active.versions[0].version_id!==id)throw Error('Check deployment state')
console.log('Activated',id)
