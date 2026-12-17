import {readFileSync,writeFileSync} from 'node:fs'
import {summarize} from './summarize.mjs'
const [journal,log,out]=process.argv.slice(2)
const r=JSON.parse(readFileSync(journal))
r.background=readFileSync(log,'utf8').split('\n').filter(line=>line.startsWith('{"event":"firestore_read_meter"')).map(line=>{
 const {eventId,parentEventId,estimatedReads,status,resources}=JSON.parse(line)
 return {eventId,parentEventId,estimatedReads,status,resources}
})
console.log(summarize(r))
writeFileSync(out,JSON.stringify(r,null,2),{flag:'wx'})
