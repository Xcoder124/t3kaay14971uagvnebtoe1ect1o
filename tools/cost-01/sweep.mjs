import {register,local,check} from './registration.mjs'
export async function sweep(){
  const rows=[]
  for(const batchSize of [25,50,125,250]){
    const batches=250/batchSize
    const adapter=local()
    const result=await register({batchSize,batches,grade:'11',section:'COSTTEST'},adapter,()=>{})
    const observed=adapter.listSizes().reduce((a,b)=>a+b,0)
    const expected=batchSize*batches*(batches-1)/2
    check(observed===expected&&result.registered===250,'list model mismatch')
    rows.push({batches,batchSize,registered:result.registered,documentsEnumerated:observed,listCalls:batches,estimatedListReadsOnly:observed+1})
  }
  return {synthetic:true,initialRoster:0,qualified:false,rows}
}
