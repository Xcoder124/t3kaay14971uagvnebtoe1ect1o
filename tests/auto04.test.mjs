import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,readFileSync,rmSync,readdirSync,symlinkSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
const row={event:'firestore_read_meter',schemaVersion:2,eventId:'private-test-id',startedAt:'2026-01-01T00:15:00Z',method:'CRON',route:'_scheduled',status:200,durationMs:10,estimatedReads:3};
function run(fn){const d=mkdtempSync(join(tmpdir(),'auto04-'));try{const f=join(d,'input.json'),o=join(d,'out');writeFileSync(f,JSON.stringify([row]));const exec=(args=['CB-001'],file=f)=>spawnSync(process.execPath,['scripts/cost-analysis/auto04.mjs',file,o,...args],{encoding:'utf8'});fn({f,o,exec});}finally{rmSync(d,{recursive:true,force:true});}}
test('fixture produces eight files and never certifies',()=>run(({o,exec})=>{assert.equal(exec().status,0);assert.equal(readdirSync(o).length,8);const m=JSON.parse(readFileSync(join(o,'manifest.json')));assert.equal(m.synthetic,true);assert.equal(m.benchmarkAccepted,false);assert.match(m.inputSha256,/^[a-f0-9]{64}$/);assert.equal(m.status,'conditional');}));
test('manual window and cap recorded',()=>run(({o,exec})=>{assert.equal(exec(['CB-001','2026-01-01T00:00:00Z','2026-01-01T01:00:00Z','1','manual']).status,0);const r=JSON.parse(readFileSync(join(o,'report.json')));assert.ok(r.evidence.issues.some(i=>i.code==='POSSIBLE_EXPORT_LIMIT'));}));
test('manual requires window',()=>run(({exec})=>assert.equal(exec(['CB-001','','','','manual']).status,1)));
test('reject unknown benchmark',()=>run(({exec})=>assert.equal(exec(['bad']).status,1)));
test('reject malformed cap',()=>run(({exec})=>assert.equal(exec(['CB-001','','','1e2']).status,1)));
test('reject malformed window',()=>run(({exec})=>assert.equal(exec(['CB-001','today','tomorrow']).status,1)));
test('reject missing file',()=>run(({exec,f})=>assert.equal(exec(['CB-001'],f+'missing').status,1)));
test('reject oversized file',()=>run(({exec,f})=>{writeFileSync(f,Buffer.alloc(5*1024*1024+1));assert.equal(exec().status,1);}));
test('invalid evidence produces diagnostic artifact and fails',()=>run(({exec,f,o})=>{writeFileSync(f,'[]');assert.equal(exec().status,1);assert.equal(JSON.parse(readFileSync(join(o,'manifest.json'))).status,'invalid');}));
test('malformed input does not leak raw content',()=>run(({exec,f})=>{writeFileSync(f,'private-secret');const r=exec();assert.equal(r.status,1);assert.ok(!(r.stdout+r.stderr).includes('private-secret'));}));
test('no raw event id in artifacts',()=>run(({exec,o})=>{assert.equal(exec().status,0);for(const n of readdirSync(o))assert.ok(!readFileSync(join(o,n),'utf8').includes('private-test-id'));}));
test('refuse overwrite',()=>run(({exec})=>{assert.equal(exec().status,0);assert.equal(exec().status,1);}));
