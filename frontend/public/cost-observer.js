/* Opt-in, local-only resource timing. No network or persistent telemetry writes. */
(function(root){
 'use strict';
 function createObserver(apiBase, origin){
  const totals=Object.create(null); let entries=0;
  function add(e){
   let u;try{u=new URL(e.name,origin);}catch{return;}
   let service='other';
   if(apiBase && u.origin===new URL(apiBase,origin).origin)service='workerOrigin';
   else if(/\.(firebaseio\.com|firebasedatabase\.app)$/.test(u.hostname))service='rtdb';
   else if(['identitytoolkit.googleapis.com','securetoken.googleapis.com'].includes(u.hostname))service='firebaseAuth';
   else if(u.origin===origin)service='sameOrigin';
   const kind=['fetch','xmlhttprequest','script','link','img','css','iframe'].includes(e.initiatorType)?e.initiatorType:'other';
   const key=service+'.'+kind; const b=totals[key]||=( {entries:0,reportedTransferBytes:0,reportedDecodedBytes:0,zeroTransferEntries:0});
   b.entries++;entries++;b.reportedTransferBytes+=Number(e.transferSize)||0;b.reportedDecodedBytes+=Number(e.decodedBodySize)||0;if(!e.transferSize)b.zeroTransferEntries++;
  }
  return {add,snapshot:()=>JSON.parse(JSON.stringify({schemaVersion:1,entries,totals,limitations:['Resource Timing only; zero bytes may indicate cache or restricted timing','WebSocket messages, SDK internals and provider billing are not measured']}))};
 }
 if(typeof module==='object'&&module.exports){module.exports={createObserver};return;}
 if(!root || !root.PerformanceObserver || new URLSearchParams(root.location.search).get('costTelemetry')!=='1')return;
 const meter=createObserver(root.EBOTO_CONFIG?.API_BASE_URL,root.location.origin);
 const observer=new root.PerformanceObserver(list=>list.getEntries().forEach(meter.add));
 try{observer.observe({type:'resource',buffered:true});}catch{return;}
 root.EBOTO_COST=Object.freeze({snapshot(){observer.takeRecords().forEach(meter.add);return meter.snapshot();},stop(){observer.takeRecords().forEach(meter.add);observer.disconnect();return meter.snapshot();}});
})(typeof window==='undefined'?null:window);
