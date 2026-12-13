// Compare normalized AUTO-04 artifacts, never raw telemetry.
const finite=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0;
const integer=x=>Number.isSafeInteger(x)&&x>=0;
export function compareRuns(a,b,{threshold=10,minSamples=20}={}){
 if(!finite(threshold)||threshold>100||!integer(minSamples)||minSamples<1)throw Error('Invalid policy');
 const reasons=[];for(const x of [a,b]){const m=x.manifest,r=x.report,s=r?.summary;if(m?.schemaVersion!==1||!/^CB-00[1-6]$/.test(m.benchmark)||!['fixture','manual'].includes(m.mode)||m.synthetic!==(m.mode==='fixture')||!['conditional','valid'].includes(m.status)||r?.status!==m.status||!integer(s?.events)||s.events!==m.uniqueMeters||!integer(s?.successfulHttpOperations)||s.successfulHttpOperations>s.events||!/^[a-f0-9]{64}$/.test(m.inputSha256??'')||!Array.isArray(r.endpoints))throw Error('Invalid artifact');}
 if(a.manifest.benchmark!==b.manifest.benchmark)reasons.push('BENCHMARK_MISMATCH');
 if(a.manifest.synthetic!==b.manifest.synthetic)reasons.push('MODE_MISMATCH');
 if(a.manifest.inputSha256===b.manifest.inputSha256)reasons.push('SAME_INPUT');
 const span=x=>{const w=x.manifest.requestedWindow;return w?Date.parse(w.end)-Date.parse(w.start):NaN;};
 const da=span(a),db=span(b);if(!(da>0&&db>0&&da===db))reasons.push('WINDOW_NOT_MATCHED');
 const mix=x=>JSON.stringify(x.report.endpoints.map(e=>[e.endpoint,e.events,e.successfulHttpOperations,e.httpErrors]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
 if(mix(a)!==mix(b))reasons.push('WORKLOAD_MISMATCH');
 const rows=[];function metric(name,x,y){const delta=finite(x)&&finite(y)?y-x:null;const percent=delta!==null&&x>0?100*delta/x:null;rows.push({metric:name,baseline:finite(x)?x:null,current:finite(y)?y:null,delta,percent,classification:delta===null?'unavailable':reasons.length?'not_comparable':percent===null?(delta===0?'stable':'zero_baseline'):percent>threshold?'regression':percent< -threshold?'improvement':'stable'});}
 const s=a.report.summary,t=b.report.summary;
 for(const k of ['estimatedReads','firestoreWrites','externalFetchAttempts','rtdbRequests','kv.get','kv.put']){const get=z=>z.events>0&&z.reportedEvents?.[k]===z.events?z.totals?.[k]:null;metric(k,get(s),get(t));}
 for(const k of ['mean','p95','p99'])metric('latencyMs.'+k,s.latencyMs?.count>=minSamples?s.latencyMs[k]:null,t.latencyMs?.count>=minSamples?t.latencyMs[k]:null);
 metric('successfulHttpReadsPerOperation',s.successfulHttpOperations?s.successfulHttpReadsPerOperation:null,t.successfulHttpOperations?t.successfulHttpReadsPerOperation:null);
 return {schemaVersion:1,benchmark:a.manifest.benchmark,threshold,minSamples,status:reasons.length?'not_comparable':'exploratory',reasons,benchmarkAccepted:false,rows,notes:['Coverage and experimental controls are not independently verified.','Threshold classifications are descriptive, not statistical significance or release gates.','Resource counters are estimates, not provider billing.']};
}
