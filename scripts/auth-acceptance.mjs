import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
export function evaluate(summary, baseline, integrity, runId, count=50){
 const m=summary.metrics??{}, s=summary.setup_data??{}, checks=[];
 const check=(name,actual,expected,ok)=>checks.push({name,actual:actual??null,expected,pass:!!ok});
 const metric=(key,field,limit,op)=>{const v=m[key]?.values?.[field];check(`${key}.${field}`,v,`${op} ${limit}`,typeof v==='number'&&Number.isFinite(v)&&(op==='='?v===limit:op==='>='?v>=limit:v<=limit));};
 check('run identity',s.runId,runId,!!runId&&s.runId===runId&&baseline?.runId===runId);
 check('scope',baseline?.electionId,'matching independent report',!!baseline?.electionId&&integrity?.electionId===baseline.electionId&&s.version===baseline.version&&integrity?.version===baseline.version);
 check('controlled workload',baseline?.count,`${count} voters, 25/min, queue off`,s.count===count&&baseline?.count===count&&baseline?.rate===25&&baseline?.queue===false&&s.queue===false&&s.mode==='election'&&baseline?.mode==='election');
 for(const k of ['journeys_started','journeys_finished','ballots_confirmed'])metric(k,'count',count,'=');
 for(const k of ['unknown_outcomes','dropped_iterations','recovered_ballots'])metric(k,'count',0,'=');
 metric('journey_success','rate',.999,'>=');metric('http_req_failed','rate',.001,'<=');
 for(const [step,field,limit] of [['verify','avg',700],['verify','p(95)',1000],['verify','p(99)',1500],['candidates','p(95)',1000],['vote','p(95)',2000],['vote','p(99)',4000]])metric(`http_req_duration{step:${step}}`,field,limit,'<=');
 const thresholds=Object.values(m).flatMap(x=>Object.values(x.thresholds??{}));check('configured thresholds',thresholds.length,'at least 11, all pass',thresholds.length>=11&&thresholds.every(x=>x.ok===true));
 const normalize=x=>JSON.stringify(Object.entries(x??{}).flatMap(([p,cs])=>Object.entries(cs).filter(([,n])=>n!==0).map(([h,n])=>[p,h,n])).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
 check('independent tally',integrity?.ballotCount,count,integrity?.ballotCount===count&&!!baseline?.expected&&Object.keys(baseline.expected).length>0&&!!integrity?.tally&&normalize(baseline.expected)===normalize(integrity.tally));
 check('integrity findings',integrity?.mismatches,0,integrity?.mismatches===0);
 const r=integrity?.readTelemetry;check('complete voter read telemetry',r?.estimatedReads,`<= ${count*12}`,r?.complete===true&&r?.journeys===count&&Number.isFinite(r?.estimatedReads)&&r.estimatedReads>=0&&r.estimatedReads<=count*12);
 return {status:checks.every(x=>x.pass)?'EVIDENCE_CHECKS_PASS':'NOT_ACCEPTED',checks,notice:'Evidence consistency only; not independent certification or proof of provenance.'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const [summary,events,integrity,runId,count]=process.argv.slice(2);try{const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));const lines=fs.readFileSync(events,'utf8').split('\n');const baselines=lines.flatMap(l=>{try{const x=JSON.parse(l.slice(l.indexOf('{')));return x.event==='baseline'?[x]:[]}catch{return []}});if(baselines.length!==1)throw Error('Expected exactly one baseline event');const result=evaluate(read(summary),baselines[0],integrity==='-'?null:read(integrity),runId,count?Number(count):50);console.log(JSON.stringify(result,null,2));process.exitCode=result.status==='EVIDENCE_CHECKS_PASS'?0:1;}catch(e){console.error(e.message);process.exitCode=2;}}
