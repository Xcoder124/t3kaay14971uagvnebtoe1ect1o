import {acquire} from './cloudflare.mjs'
import {readFileSync,writeFileSync} from 'node:fs'
const read=p=>JSON.parse(readFileSync(p))
const {accountId:account,worker,telemetryToken:token}=read(process.argv[2]).cloudflare
if(!/^[a-f0-9]{32}$/i.test(account))throw Error('account')
for(const r of Array.from({length:24},(_,i)=>({benchmark:i,window:{start:new Date(Date.UTC(2026,11,15,i)).toISOString(),end:new Date(Date.UTC(2026,11,15,i+1)).toISOString()}}))){
 try{
 const {rows}=await acquire({account,worker,token,...r.window})
 const events=rows.filter(x=>Date.parse(x.startedAt)>=Date.parse(r.window.start)&&Date.parse(x.startedAt)<Date.parse(r.window.end))
 console.log(r.benchmark,events.length)
 writeFileSync(process.argv[3]+'/'+r.benchmark+'.meters.json',JSON.stringify(events),{flag:'wx',mode:0o600})
 }catch(e){process.exitCode=2; console.log(r.benchmark,/^Cloudflare HTTP \d+$|^No structured meters found$/.test(e.message)?e.message:e.code??'Unavailable')}
}
