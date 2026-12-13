import {isDeepStrictEqual} from 'node:util';
const count = x => Number.isSafeInteger(x) && x >= 0;
const date = x => typeof x === 'string' && Number.isFinite(Date.parse(x));
export function validateTelemetry(rows, {start,end,exportLimit}={}) {
  if ((start!==undefined || end!==undefined) && (!date(start)||!date(end)||Date.parse(start)>=Date.parse(end))) throw new Error('Invalid observation window');
  if(exportLimit!==undefined && (!count(exportLimit)||exportLimit===0)) throw new Error('Invalid export limit');
  const issues=[], meters=[], seen=new Map(), invocations=new Set(), linked=new Set(), times=[], versions=new Set();
  let duplicates=0, ignored=0, invalid=0, reads=0, writes=0;
  const issue=(code,severity,index)=>issues.push({code,severity,...(index===undefined?{}:{index})});
  for(const [index,row] of rows.entries()) {
    const s=row.source??row, meta=row.$metadata??{}, w=row.$workers??{};
    if(date(row.timestamp)) times.push(Date.parse(row.timestamp));
    if(w.scriptVersion?.id) versions.add(w.scriptVersion.id);
    if(w.truncated===true) issue('TRUNCATED_RECORD','warning',index);
    if(meta.type==='cf-worker-event' && typeof meta.requestId==='string') invocations.add(meta.requestId);
    if(s.event!=='firestore_read_meter'){ignored++;continue;}
    if(![1,2].includes(s.schemaVersion)||typeof s.method!=='string'||typeof s.route!=='string'||!count(s.estimatedReads)||!count(s.durationMs)||!Number.isInteger(s.status)||s.status<100||s.status>599|| (s.schemaVersion===2 && (typeof s.eventId!=='string'||!s.eventId.trim()||!date(s.startedAt))) || (s.resources?.firestoreWrites!==undefined&&!count(s.resources.firestoreWrites))) {
      invalid++;issue('INVALID_METER','error',index);continue;
    }
    if(s.schemaVersion===1) issue('LEGACY_SCHEMA','warning',index);
    if(s.eventId){if(seen.has(s.eventId)){duplicates++;if(!isDeepStrictEqual(seen.get(s.eventId),s))issue('CONFLICTING_EVENT_ID','error',index);continue;}seen.set(s.eventId,s);}
    else issue('MISSING_DEDUP_KEY','warning',index);
    if(date(s.startedAt))times.push(Date.parse(s.startedAt));
    if(meta.requestId && s.method!=='BACKGROUND')linked.add(meta.requestId);
    meters.push(s);reads+=s.estimatedReads;writes+=s.resources?.firestoreWrites??0;
  }
  for(const s of meters) if(s.method==='BACKGROUND' && (!s.parentEventId||!seen.has(s.parentEventId)))issue('MISSING_BACKGROUND_PARENT','warning');
  if([...invocations].some(x=>!linked.has(x)))issue('INVOCATION_WITHOUT_METER','warning');
  if(versions.size>1)issue('MIXED_DEPLOYMENTS','warning');
  if(!meters.length)issue('NO_METERS','error');
  if(exportLimit!==undefined && rows.length>=exportLimit)issue('POSSIBLE_EXPORT_LIMIT','warning');
  const first=times.length?Math.min(...times):null,last=times.length?Math.max(...times):null;
  if(start && times.some(t=>t<Date.parse(start)||t>Date.parse(end)))issue('OUTSIDE_REQUESTED_WINDOW','warning');
  // Event timestamps alone cannot establish coverage, especially for idle workloads.
  issue('COVERAGE_NOT_INDEPENDENTLY_VERIFIED','warning');
  return {status:issues.some(x=>x.severity==='error')?'invalid':'conditional',records:rows.length,uniqueMeters:meters.length,duplicates,ignored,invalid,invocations:invocations.size,estimatedReads:reads,recordedWrites:writes,observedStart:first===null?null:new Date(first).toISOString(),observedEnd:last===null?null:new Date(last).toISOString(),requestedWindow:start?{start,end}:null,issues};
}
