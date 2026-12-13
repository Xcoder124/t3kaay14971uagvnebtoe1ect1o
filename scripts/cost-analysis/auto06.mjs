import {acquire} from './cloudflare.mjs';import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
let temp;try{const [out,benchmark,start,end]=process.argv.slice(2);if(!out||!/^CB-00[1-6]$/.test(benchmark))throw Error();const {rows,evidence}=await acquire({account:process.env.CF_ACCOUNT_ID,token:process.env.CF_API_TOKEN,worker:process.env.CF_WORKER_NAME,start,end});temp=mkdtempSync(join(tmpdir(),'eboto-'));const input=join(temp,'meters.json');writeFileSync(input,JSON.stringify(rows),{mode:0o600});const r=spawnSync(process.execPath,[fileURLToPath(new URL('./auto04.mjs',import.meta.url)),input,out,benchmark,start,end,'','manual'],{stdio:'inherit'});if(r.status!==0)throw Error();writeFileSync(join(out,'acquisition.json'),JSON.stringify(evidence,null,2),{flag:'wx'});console.log('AUTO-06: conditional acquisition complete');}catch (error) {
    const message = error?.message ?? '';

    const allowed = new Set([
        'Invalid acquisition configuration',
        'Cloudflare transport failed',
        'Missing API response body',
        'Response too large',
        'Invalid API JSON',
        'Unexpected API response',
        'Cloudflare API reported failure',
        'Missing API result',
        'Unexpected API query status',
        'Unexpected API events structure',
        'API event limit exceeded',
        'Unexpected event scope',
        'Repeated or missing cursor',
        'Meter limit exceeded',
        'Page budget exhausted',
        'No structured meters found',
        'Invalid meter',
        'Invalid meter counter'
    ]);

    const safeMessage =
        allowed.has(message) ||
        /^Cloudflare HTTP [1-5]\d{2}$/.test(message)
            ? message
            : 'Unclassified acquisition or analysis error';

    console.error('AUTO-06 failed:', safeMessage);

    process.exitCode = 1;
}
}finally{if(temp)rmSync(temp,{recursive:true,force:true});}
