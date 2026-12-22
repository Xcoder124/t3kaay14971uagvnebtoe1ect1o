import {createHash} from 'node:crypto';
import {readFileSync,existsSync,readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {localOnly,selfTest} from './safety.mjs';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const json=f=>JSON.parse(readFileSync(f,'utf8'));
const hash=f=>createHash('sha256').update(readFileSync(f)).digest('hex');
const node=process.execPath;
const [stage='full',part]=process.argv.slice(2);
const groups={full:['account','finance','workerd','browser','bench','model'],runtime:['account','finance','workerd'],browser:['browser'],empirical:['browser','bench','model'],historical:['repro']};
function run(cmd,args){
 const r=spawnSync(cmd,args,{stdio:'inherit',env:{...process.env,CI:'true',FIREBASE_CLI_DISABLE_UPDATE_CHECK:'true',WRANGLER_SEND_METRICS:'false'}});
 if(r.error)throw r.error;
 if(r.status!==0)throw Error('Qualification stopped, exit '+r.status);
}
localOnly(process.env);selfTest();
const group=stage==='inside'?part:stage;
if(group!=='check'&&!Object.hasOwn(groups,group))throw Error('Unknown qualification group');
if(stage==='inside'){
 assert.equal(process.env.FIRESTORE_EMULATOR_HOST,'127.0.0.1:18222');
 assert.equal(process.env.FIREBASE_DATABASE_EMULATOR_HOST,'127.0.0.1:19222');
 for(const name of groups[group]){console.log('RUN',name);run(node,['prehost/'+name+'.mjs'])}
 process.exit(0);
}
if(readdirSync('.').some(f=>/^(?:\.env(?:\.|$)|\.dev\.vars|wrangler\.toml|\.firebaserc|service-account)/.test(f)))throw Error('Use a clean source tree without deployment files');
const manifest=json(group==='historical'?'prehost/rc7.json':'prehost/source.json');
for(const [file,digest] of Object.entries(manifest))if(hash(file)!==digest)throw Error('Source checksum mismatch '+file);
console.log('SHA-256 inventory',Object.keys(manifest).length,'entries verified');
assert.equal(hash('src/routes/voters.js'),'f6c1b0fc581afeb26cb8bb231def020a78879d22120a78bc44ddbab19454ebd7');
assert.equal(process.versions.node.split('.')[0],'24','Use Node 24 LTS');
const j=spawnSync('java',['-version'],{encoding:'utf8'});
assert.match(j.stderr,/version "21[."]/);
const locked=json('package-lock.json').packages;
const versions={node:process.version,java:j.stderr.split('\n')[0]};
for(const name of ['firebase-tools','@playwright/test','wrangler','hono','miniflare','esbuild','workerd']){
 const key='node_modules/'+name;
 versions[name]=json(key+'/package.json').version;
 assert.equal(versions[name],locked[key].version);
}
console.log(versions);
const template=readFileSync('wrangler.example.toml','utf8');
for(const required of ['BILLING_ENFORCEMENT_MODE = "audit"','BILLING_LIVE_ENABLED = "false"','PADDLE_ENVIRONMENT = "sandbox"'])assert.ok(template.includes(required));
const config=json('firebase.integration.json');
for(const [key,v] of Object.entries(config.emulators))if(key!=='ui')assert.equal(v.host,'127.0.0.1');
assert.equal(config.emulators.firestore.port,18222);assert.equal(config.emulators.database.port,19222);
if(['browser','full','empirical','check'].includes(group)){
 const {chromium}=await import('@playwright/test');
 assert.ok(existsSync(process.env.CHROMIUM_PATH||(existsSync('/usr/bin/chromium')?'/usr/bin/chromium':chromium.executablePath())),'Install Chromium and set CHROMIUM_PATH to its executable');
}
if(group==='check')process.exit(0);
if(group==='full'||group==='historical'){
 const files=readdirSync('tests').filter(f=>f.endsWith('.test.mjs')).sort().map(f=>'tests/'+f);
 run(node,['--test','--test-reporter=tap',...files]);
}
run(node,['node_modules/firebase-tools/lib/bin/firebase.js','emulators:exec','--only','firestore,database','--project','demo-eboto-integration','--config','firebase.integration.json','node prehost/run.mjs inside '+group]);
console.log('Completed',group);
