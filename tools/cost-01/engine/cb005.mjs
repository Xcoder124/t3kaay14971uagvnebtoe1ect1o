// Offline-only CB-005 contract evaluator. No network or credentials.
import {writeFileSync,mkdirSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
export const scenarios=['EX-01','EX-02','EX-03','EX-04','EX-05','EX-06','EX-07','EX-08','EX-09','EX-10'];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const denied=r=>r?.status===401&&r.body?.error==='Invalid Credentials.';
const code=(r,c)=>r?.status===403&&r.body?.code===c;
const confirmed=r=>r?.status===200&&r.body?.success===true&&hex(r.body.receipt)&&hex(r.body.hash);
const qr=r=>r?.status===200&&r.body?.success===true&&r.body?.outcome==='confirmed';
export function evaluate(id,e){
 const {first,second,before,after,scope,recovery}=e;
 if(!Number.isSafeInteger(before)||before<0||!Number.isSafeInteger(after)||after<0||e.evidenceScope!==scope||!scope)return false;
 const delta=after-before;
 switch(id){
 case 'EX-01':case 'EX-02':return denied(first)&&delta===0;
 case 'EX-03':return code(first,'ALREADY_VOTED')&&delta===0;
 case 'EX-04':return code(first,'SESSION_EXPIRED')&&delta===0;
 case 'EX-05':return confirmed(first)&&first.body.replayed===false&&confirmed(second)&&second.body.replayed===true&&first.body.receipt===second.body.receipt&&first.body.hash===second.body.hash&&delta===1;
 case 'EX-06':return first?.transportLost===true&&recovery?.status===200&&recovery.body?.status==='CONFIRMED'&&recovery.body.electionId===scope&&hex(recovery.body.receipt)&&hex(recovery.body.hash)&&delta===1;
 case 'EX-07':return qr(first)&&first.body.duplicate!==true&&delta===1;
 case 'EX-08':return delta===0&&((qr(first)&&first.body.duplicate===true)||(first?.status===200&&first.body?.outcome==='rejected'&&first.body.errorCode==='DUPLICATE_TRANSACTION'));
 case 'EX-09':return first?.status===200&&first.body?.outcome==='rejected'&&first.body?.errorCode==='INVALID_FORMAT'&&delta===0;
 case 'EX-10':return first?.status===200&&first.body?.success===true&&second?.status===401&&delta===0;
 default:return false;
 }
}
const response=(status,body)=>({status,body});
export function fixture(id){const e={scope:'offline-synthetic',evidenceScope:'offline-synthetic',before:0,after:0};const ballot={success:true,receipt:'a'.repeat(64),hash:'b'.repeat(64)};
 switch(id){
 case 'EX-01':case 'EX-02':e.first=response(401,{error:'Invalid Credentials.'});break;
 case 'EX-03':e.first=response(403,{code:'ALREADY_VOTED'});break;
 case 'EX-04':e.first=response(403,{code:'SESSION_EXPIRED'});break;
 case 'EX-05':e.first=response(200,{...ballot,replayed:false});e.second=response(200,{...ballot,replayed:true});e.after=1;break;
 case 'EX-06':e.first={transportLost:true};e.recovery=response(200,{...ballot,status:'CONFIRMED',electionId:e.scope});e.after=1;break;
 case 'EX-07':e.first=response(200,{success:true,outcome:'confirmed'});e.after=1;break;
 case 'EX-08':e.first=response(200,{success:true,outcome:'confirmed',duplicate:true});break;
 case 'EX-09':e.first=response(200,{outcome:'rejected',errorCode:'INVALID_FORMAT'});break;
 case 'EX-10':e.first=response(200,{success:true});e.second=response(401,{});break;
 default:throw Error('Unknown scenario');}return e;
}
export function runOffline(){return scenarios.flatMap(id=>Array.from({length:5},(_,i)=>({scenario:id,repetition:i+1,mode:'synthetic-contract',passed:evaluate(id,fixture(id))===true})));}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const rows=runOffline();const summary={benchmark:'CB-005',synthetic:true,benchmarkAccepted:false,liveRequests:0,passed:rows.filter(r=>r.passed).length,total:rows.length};mkdirSync('offline-output',{recursive:true});writeFileSync('offline-output/summary.json',JSON.stringify(summary,null,2));writeFileSync('offline-output/events.jsonl',rows.map(r=>JSON.stringify(r)).join('\n')+'\n');console.log(summary);if(summary.passed!==summary.total)process.exitCode=1;}
