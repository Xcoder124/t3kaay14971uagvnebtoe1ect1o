import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(x).digest('hex');
const counters='firestoreWrites externalFetchAttempts firestoreCommitAttempts firestoreCommitMutationAttempts firestoreAggregationBillingUnknown rtdbRequests rtdbTransactionAttempts rtdbConsumedBodyBytes rtdbDeclaredResponseBytes rtdbRequestBodyBytes cacheHits cacheLoads'.split(' ');
const routes=new Set('/settings /dashboard /verify /vote /logout /candidates /vote/recovery /recovery/credential /assisted-device/status /api/firebase-config /api/system/quota-status /admin/login /admin/alerts /admin/alerts/status /admin/election/state /admin/manual-verifications /admin/status /api/admin/diagnostics /api/admin/firebase-usage /api/admin/system-health/readings _scheduled'.split(' '));
const count=x=>Number.isSafeInteger(x)&&x>=0;
function number(x){if(!count(x))throw Error('Invalid meter counter');return x;}
export function sanitize(s){if(s?.event!=='firestore_read_meter')return null;if(s.schemaVersion!==2||typeof s.eventId!=='string'||!s.eventId||!Number.isFinite(Date.parse(s.startedAt))||!Number.isInteger(s.status)||s.status<100||s.status>599)throw Error('Invalid meter');const o={event:s.event,schemaVersion:2,eventId:hash(s.eventId),startedAt:new Date(s.startedAt).toISOString(),method:['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','CRON','BACKGROUND'].includes(s.method)?s.method:'UNKNOWN',route:routes.has(s.route)?s.route:'[unclassified]',status:s.status,durationMs:number(s.durationMs),estimatedReads:number(s.estimatedReads)};if(typeof s.parentEventId==='string')o.parentEventId=hash(s.parentEventId);for(const k of ['readRequests','failedReadRequests','aggregationRequests'])if(s[k]!==undefined)o[k]=number(s[k]);o.resources={};for(const k of counters)if(s.resources?.[k]!==undefined||s[k]!==undefined)o.resources[k]=number(s.resources?.[k]??s[k]);for(const [b,ops] of Object.entries({kv:['get','put','delete','list'],r2:['get','put','delete','list','head']}))for(const k of ops)if(s.resources?.[b]?.[k]!==undefined)(o.resources[b]??={})[k]=number(s.resources[b][k]);return o;}
export async function acquire({account,token,worker,start,end,limit=500,maxPages=20,now=Date.now(),fetcher=fetch}){const from=Date.parse(start),to=Date.parse(end);if(!/^[a-f0-9]{32}$/i.test(account)||!token||!/^[a-z0-9_-]{1,100}$/i.test(worker)||!Number.isFinite(from)||!Number.isFinite(to)||from>=to||to>now||from<now-7*86400000||to-from>3600000||!Number.isInteger(limit)||limit<1||limit>2000||!Number.isInteger(maxPages)||maxPages<1||maxPages>20)throw Error('Invalid acquisition configuration');let offset, pages=0, scanned=0;const rows=[],seen=new Set();let complete=false;while(pages<maxPages){const body={queryId:'eboto-auto06',dry:true,view:'events',timeframe:{from,to},limit,parameters:{datasets:['workers'],filters:[{key:'$metadata.service',operation:'eq',type:'string',value:worker}]},...(offset?{offset,offsetDirection:'next'}:{})};let res;try{res=await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000)});}catch{throw Error('Cloudflare transport failed');}if(!res.ok)throw Error(`Cloudflare HTTP ${res.status}`);const reader=res.body.getReader();let size=0;const chunks=[];while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>10*1024*1024){await reader.cancel();throw Error('Response too large');}chunks.push(value);}let j;try{j=JSON.parse(Buffer.concat(chunks).toString());}catch{throw Error('Invalid API JSON');}const result=j.result, events=result?.events?.events;console.log(
    'AUTO-06 API structure:',
    JSON.stringify({
        success: j.success === true,
        responseKeys: Object.keys(j ?? {}),
        resultKeys: Object.keys(result ?? {}),
        status: ['COMPLETED', 'RUNNING', 'FAILED', 'PENDING']
            .includes(result?.status)
            ? result.status
            : typeof result?.status,
        eventsContainerType: Array.isArray(result?.events)
            ? 'array'
            : typeof result?.events,
        eventsContainerKeys: Object.keys(result?.events ?? {})
            .filter(k => !/^\d+$/.test(k)),
        eventsIsArray: Array.isArray(events),
        eventCount: Array.isArray(events)
            ? events.length
            : null,
        errorCount: Array.isArray(j.errors)
            ? j.errors.length
            : null,
        requestedLimit: limit
    }, null, 2)
);
if(j.success!==true||result.status!=='COMPLETED'||!Array.isArray(events)||events.length>limit)throw Error('Unexpected API response');pages++;for(const e of events){if(e.$metadata?.service!==worker||e.$workers?.truncated===true||!Number.isFinite(e.timestamp)||e.timestamp<from||e.timestamp>to)throw Error('Unexpected event scope');const id=e.$metadata?.id;if(typeof id!=='string'||!id||seen.has(id))throw Error('Repeated or missing cursor');seen.add(id);scanned++;const s=sanitize(e.source);if(s)rows.push(s);if(rows.length>10000)throw Error('Meter limit exceeded');}if(events.length<limit){complete=true;break;}offset=events.at(-1).$metadata.id;}if(!complete)throw Error('Page budget exhausted');if(!rows.length)throw Error('No structured meters found');return {rows,evidence:{pages,scanned,meters:rows.length,requestedWindow:{start,end},coverageVerified:false,benchmarkAccepted:false}};}
