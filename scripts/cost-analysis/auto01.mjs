import {readFileSync} from 'node:fs';
import {parseTelemetry} from './parser.mjs';
import {validateTelemetry} from './validator.mjs';
try {
 const [file,start,end,limit]=process.argv.slice(2);
 if(!file)throw new Error('Usage: node scripts/cost-analysis/auto01.mjs FILE [START END EXPORT_LIMIT]');
 const result=validateTelemetry(parseTelemetry(readFileSync(file,'utf8')),{start,end,exportLimit:limit===undefined?undefined:Number(limit)});
 console.log(JSON.stringify(result,null,2));if(result.status==='invalid')process.exitCode=1;
}catch{console.error('AUTO-01: unable to parse input or validate arguments');process.exitCode=1;}
