import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const read=name=>JSON.parse(readFileSync('observations/'+name+'.json'));
const runs=read('cohorts'),traces=read('polling').traces;
const calibration=[0,1,10],holdout=[50,100,500];
const stats={calibration,holdout,classes:{
 essential:'Authoritative order, identity, payment verification, ledger, entitlement and durable event evidence.',
 conditional:'Retry, disputed payment, recovery, and refresh after expiration.',
 redundant:'A repeated computation with identical authorized inputs and no independent freshness requirement.',
 avoidable:'Only the delta between runs with identical verified outcomes for the named optimization.',
 unverified:'No inferred cost for unobserved dimensions.'
},fits:[],validation:[],deltas:[],poll:[]};
const by=(size,enabled)=>runs.find(r=>r.size===size&&r.enabled===enabled);
for(const enabled of [false,true]){
 const series=size=>by(size,enabled);
 // Fixed composition: one cold key, ceil(N/10) duplicate checkout + webhook pairs.
 // Fit intercept, first active batch and marginal purchases independently per dimension.
 for(const dim of ['get','commit','submitted','confirmed','preview','create','canonical','adjustments','queue','nodeCpuMs']){
  const y=n=>dim==='nodeCpuMs'?series(n).nodeCpuMs:series(n).resources[dim]??0;
  const b=y(0);
  const a=(y(10)-y(1))/9;
  const duplicate=y(1)-b-a;
  const once=dim==='preview'&&enabled;
  const errors=[];
  for(const n of holdout){
   const predicted=b+a*n+duplicate*(once?1:Math.ceil(n/10));
   const observed=y(n),abs=Math.abs(predicted-observed);
   errors.push(abs);
   stats.validation.push({enabled,dim,n,predicted,observed,abs,relative:observed?abs/observed:null});
  }
  stats.fits.push({enabled,dim,b,a,extra:duplicate,feature:once?'positive workload':'duplicate pairs',mae:errors.reduce((a,b)=>a+b,0)/errors.length});
 }
}
const reduction=(a,b)=>a>0?1-b/a:null;
for(const n of calibration.concat(holdout)){
 const a=by(n,false),b=by(n,true);assert.equal(a.state,b.state);
 const delta={n,nodeCpu:reduction(a.nodeCpuMs,b.nodeCpuMs)};
 const calls=r=>['create','canonical','adjustments','preview'].reduce((s,k)=>s+(r.resources[k]||0),0);
 for(const k of ['get','commit','confirmed','preview','queue'])delta[k]=reduction(a.resources[k],b.resources[k]);
 delta.paddleCalls=reduction(calls(a),calls(b));stats.deltas.push(delta);
}
for(const fixed of [0,1200,2000,3000]){
 const arr=traces.filter(t=>t.fixed===fixed),l=arr.map(t=>t.latency).sort((a,b)=>a-b);
 assert.deepEqual(arr.map(t=>t.completed),[1000,1300,3300,6700,10900,16500,25100]);
 const requests=arr.reduce((s,t)=>s+t.requests,0),all=arr.reduce((s,t)=>s+t.events.length,0);
 stats.poll.push({fixed,requests,all,median:l[3],p95:l[Math.ceil(.95*l.length)-1],max:l.at(-1),
   saved:fixed?reduction(requests,stats.poll[0].requests):null,allSaved:fixed?reduction(all,stats.poll[0].all):null});
}
const [broad,indexed]=read('reconciliation');
assert.equal(broad.after,indexed.after);assert.equal(broad.before,indexed.before);
stats.reconciliation={queryDocumentReduction:reduction(broad.wire.queryRows,indexed.wire.queryRows),
 documentReduction:reduction(broad.wire.get+broad.wire.queryRows,indexed.wire.get+indexed.wire.queryRows),
 requestReduction:reduction(broad.wire.get+broad.wire.query,indexed.wire.get+indexed.wire.query)};
const scenario=by(500,true).resources;
const incremental=(payment,other,allowance)=>Math.max(0,other+payment-allowance)-Math.max(0,other-allowance);
const rates={reads:0.03/1e5,writes:0.09/1e5,deletes:0.01/1e5,storageGiBHour:0.000205479,queue:0.4/1e6,worker:0.3/1e6,cpuMs:0.02/1e6,rtdbGB:1,rtdbStoredGB:5,fixed:5};
const allowances={reads:50000,writes:20000,deletes:20000,queue:1e6,worker:1e7,cpuMs:3e7};
function estimate(used){
 const modeled={reads:scenario.get,writes:scenario.confirmed,deletes:0,queue:scenario.queue*3,worker:500*5+50*2};
 const usd={};
 for(const [k,v] of Object.entries(modeled))usd[k]=incremental(v,used*allowances[k],allowances[k])*rates[k];
 return {fractionAlreadyUsed:used,modeled,usd,incrementalUSD:Object.values(usd).reduce((x,y)=>x+y,0)};
}
stats.estimate={basis:'500 purchases on one day, one paid account month, USD, measured point reads and acknowledged writes. Modeled 3 queue ops per successful message and 5 HTTP calls per order + duplicate pairs. No hosted billing data.',rates,allowances,scenarios:[0.5,0.95,1].map(estimate),
 excluded:['actual CPU','storage and network','KV / DO','authentication','provider fees','scheduled background','retries beyond test','index scans outside cohort','RTDB outside cohort']};
assert.equal(incremental(10,49995,50000),5);
writeFileSync('observations/model.json',JSON.stringify(stats,null,2)+'\n');
console.log('Independent holdout residuals, per-resource deltas and USD sensitivities written');
