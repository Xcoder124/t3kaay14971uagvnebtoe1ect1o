import {readFileSync, lstatSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {parseTelemetry} from './parser.mjs';
import {analyzeTelemetry} from './analyzer.mjs';
import {renderReports} from './reporter.mjs';
const limitBytes=5*1024*1024;
try {
 const [file,out,benchmark,start='',end='',limit='',mode='fixture']=process.argv.slice(2);
 if(!file||!out||!/^CB-00[1-6]$/.test(benchmark)||!['fixture','manual'].includes(mode))throw Error();
 if(Boolean(start)!==Boolean(end)|| (mode==='manual'&&!start))throw Error();
 if(start&&(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(start)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(end)))throw Error();
 if(limit&&!/^[1-9]\d*$/.test(limit))throw Error();
 const st=lstatSync(file);if(!st.isFile()||st.size>limitBytes)throw Error();
 const bytes=readFileSync(file);if(bytes.length>limitBytes)throw Error();
 const rows=parseTelemetry(bytes.toString('utf8'));if(rows.length>10000)throw Error();
 const a=analyzeTelemetry(rows,{start:start||undefined,end:end||undefined,exportLimit:limit?Number(limit):undefined});
 const reports=renderReports(a);
 const manifest={schemaVersion:1,benchmark,mode,synthetic:mode==='fixture',inputSha256:createHash('sha256').update(bytes).digest('hex'),inputBytes:bytes.length,status:a.status,benchmarkAccepted:false,requestedWindow:a.evidence.requestedWindow,records:a.evidence.records,uniqueMeters:a.evidence.uniqueMeters};
 mkdirSync(out);for(const [name,body] of Object.entries({...reports,'manifest.json':JSON.stringify(manifest,null,2)+'\n'}))writeFileSync(join(out,name),body,{flag:'wx'});
 console.log(`AUTO-04: ${benchmark} ${mode} ${a.status}; benchmark not certified`);
 if(a.status==='invalid')process.exitCode=1;
} catch {console.error('AUTO-04: input, configuration or report generation failed');process.exitCode=1;}
