export const project='e-boto-tcihs-630f1'
export const host=project+'-default-rtdb.asia-southeast1.firebasedatabase.app'
export function isolate(id,send){
 if(!/^[a-f0-9]{10}$/.test(id))throw Error('invalid namespace')
 const root='/cost_trials/'+id
 const db='/v1/projects/'+project+'/databases/(default)/documents'
 return async(input,options={})=>{
  const u=new URL(input),opt={...options,redirect:'error'}
  if(u.protocol!=='https:'||u.port||u.username||u.password)throw Error('unexpected origin')
  if(u.hostname===host)u.pathname=root+u.pathname
  else if(u.hostname==='firestore.googleapis.com'){
   if(u.pathname===db+':runQuery'){
    const b=JSON.parse(opt.body),q=b.structuredQuery,c=q?.from?.[0]?.collectionId
    if(!b.readTime||!['votes','voters','_meta'].includes(c)||q.from.length!==1||
       Object.keys(q.from[0]).length!==1||q.startAt||Object.keys(b).some(k=>!['structuredQuery','readTime'].includes(k)))throw Error('unexpected query')
    u.pathname=db+root+':runQuery'
    const res=await send(u,opt)
    if(!res.ok)return res
    const rows=await res.json(),prefix=db.slice(4)+root+'/'+c+'/'
    for(const row of rows)if(row.document){
     if(!row.document.name.startsWith(prefix))throw Error('unscoped result')
     row.document.name=db.slice(4)+'/'+c+'/'+row.document.name.slice(prefix.length)
    }
    return Response.json(rows)
   }
   if(u.pathname===db+':batchGet'){
    const b=JSON.parse(opt.body),prefix=db.slice(4)+'/',scoped=db.slice(4)+root+'/'
    if(!Array.isArray(b.documents)||!b.documents.length)throw Error('missing documents')
    b.documents=b.documents.map(path=>{
     if(!path.startsWith(prefix)||path.includes('..')||path.includes('%'))throw Error('unexpected document')
     return scoped+path.slice(prefix.length)
    })
    const res=await send(u,{...opt,body:JSON.stringify(b)})
    if(!res.ok)return res
    const rows=await res.json()
    for(const row of rows){
     const name=row.found?.name??row.missing
     if(!b.documents.includes(name))throw Error('unexpected snapshot')
     const local=prefix+name.slice(scoped.length)
     if(row.found)row.found.name=local
     else row.missing=local
    }
    return Response.json(rows)
   }else if(u.pathname===db+':commit'){
    const b=JSON.parse(opt.body)
    for(const w of b.writes){
     if(w.delete){
      const base=db.slice(4)+'/qr_cred_by_election/'+id+'/voters/'
      if(!w.delete.startsWith(base)||!/^[0-9a-f]{64}$/.test(w.delete.slice(base.length))||
        !w.currentDocument?.updateTime||Object.keys(w).length!==2)throw Error('only isolated credential consumption allowed')
      w.delete=db.slice(4)+root+w.delete.slice(db.slice(4).length)
      continue
     }
     const key=w.update?'update':w.transform?'transform':w.verify?'verify':null
     if(!key||w.delete||Object.keys(w).some(k=>!['currentDocument','updateMask','updateTransforms',key].includes(k)))throw Error('unexpected write')
     const path=w.update?.name??w.transform?.document??w.verify
     const prefix=db.slice(4)+'/'
     if(!path.startsWith(prefix)||path.includes('..')||path.includes('%'))throw Error('unexpected document')
     const dest=db.slice(4)+root+'/'+path.slice(prefix.length)
     if(w.update)w.update.name=dest
     else if(w.transform)w.transform.document=dest
     else w.verify=dest
    }
    opt.body=JSON.stringify(b)
   }else if(u.pathname.startsWith(db+'/'))u.pathname=db+root+u.pathname.slice(db.length)
   else throw Error('unexpected database operation')
  }else if(u.href!=='https://oauth2.googleapis.com/token'&&u.href!=='https://challenges.cloudflare.com/turnstile/v0/siteverify')throw Error('unexpected host')
  return send(u,opt)
 }
}
