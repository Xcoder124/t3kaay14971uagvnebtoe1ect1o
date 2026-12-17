import {summarize} from './summarize.mjs'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const rows=id=>summarize(JSON.parse(readFileSync(new URL('./CB-00'+id+'.json',import.meta.url))))
export function project(counts){
 const journeys=Object.values(rows(4)),{preparation,...exceptions}=rows(5)
 const result={qualified:false,estimatedReads:0,recordedWriteModel:0,rtdbRequests:0}
 for(const [key,n] of Object.entries(counts)){
  if(!Number.isSafeInteger(n)||n<0||n>1e6||!(key==='journeys'||Object.hasOwn(exceptions,key)))throw Error('Unknown block or invalid count')
  const samples=key==='journeys'?journeys:[exceptions[key]]
  const scale=n/samples.length
  for(const r of samples){
   result.estimatedReads+=r.reads*scale
   result.recordedWriteModel+=r.writes*scale
   result.rtdbRequests+=r.rtdb*scale
  }
 }
 return result
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)console.log(project(JSON.parse(process.argv[2])))
