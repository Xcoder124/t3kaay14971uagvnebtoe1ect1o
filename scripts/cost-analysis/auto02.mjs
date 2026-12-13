import {readFileSync} from 'node:fs';
import {parseTelemetry} from './parser.mjs';
import {analyzeTelemetry} from './analyzer.mjs';
try{const [file,start,end,limit]=process.argv.slice(2);if(!file)throw Error();const report=analyzeTelemetry(parseTelemetry(readFileSync(file,'utf8')),{start,end,exportLimit:limit===undefined?undefined:Number(limit)});console.log(JSON.stringify(report,null,2));if(report.status==='invalid')process.exitCode=1;}catch{console.error('AUTO-02: invalid input or arguments');process.exitCode=1;}
