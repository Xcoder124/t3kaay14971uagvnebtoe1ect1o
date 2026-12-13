import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseTelemetry} from './parser.mjs';
import {analyzeTelemetry} from './analyzer.mjs';
import {renderReports} from './reporter.mjs';
try{const [file,out,start,end,limit]=process.argv.slice(2);if(!file||!out)throw Error();const a=analyzeTelemetry(parseTelemetry(readFileSync(file,'utf8')),{start,end,exportLimit:limit===undefined?undefined:Number(limit)});const reports=renderReports(a);mkdirSync(out,{recursive:false});for(const [name,body] of Object.entries(reports))writeFileSync(join(out,name),body,{flag:'wx'});console.log(`AUTO-03: ${a.status}; reports generated`);if(a.status==='invalid')process.exitCode=1;}catch{console.error('AUTO-03: invalid input, arguments or output directory already exists');process.exitCode=1;}
