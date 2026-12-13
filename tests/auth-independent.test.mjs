import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadAuthenticationInputs} from '../src/lib/auth-independent.js';
import {createAuthLatency} from '../src/lib/auth-latency.js';
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const tick=()=>new Promise(r=>setImmediate(r));
const config={electionId:'TestElect1'};
const defaults=()=>({loadConfig:()=>config,loadVoter:()=>({grade:7}),loadDevice:()=>({}),loadAssisted:()=>null});
test('configuration and voter start together; dependent operations wait for scope',async()=>{
 const c=deferred(),v=deferred(),calls=[];
 const p=loadAuthenticationInputs({loadConfig:()=>{calls.push('config');return c.promise},loadVoter:()=>{calls.push('voter');return v.promise},loadDevice:x=>{assert.equal(x,config);calls.push('device');return {}},loadAssisted:()=>{calls.push('assisted');return null}});
 await tick();assert.deepEqual(calls,['config','voter']);c.resolve(config);await tick();assert.deepEqual(calls,['config','voter','device','assisted']);v.resolve({grade:7});assert.deepEqual(await p,{unifiedConfig:config,deviceDoc:{},assistedSession:null,voter:{grade:7}});
});
test('configuration failure retains precedence and prevents device operations',async()=>{
 const error=new Error('scope'),calls=[];
 await assert.rejects(loadAuthenticationInputs({...defaults(),loadConfig:()=>{throw error},loadVoter:()=>{calls.push('voter');throw Error('voter')},loadDevice:()=>calls.push('device'),loadAssisted:()=>calls.push('assisted')}),e=>e===error);assert.deepEqual(calls,['voter']);
});
test('voter failure propagates after all started operations finish',async()=>{
 const d=deferred(),a=deferred(),error=Error('voter');let finished=false;
 const p=loadAuthenticationInputs({...defaults(),loadVoter:()=>Promise.reject(error),loadDevice:()=>d.promise,loadAssisted:()=>a.promise});
 const checked=assert.rejects(p,e=>e===error).then(()=>{finished=true});await tick();assert.equal(finished,false);d.resolve({});await tick();assert.equal(finished,false);a.resolve(null);await checked;
});
test('optional read failures preserve null fallbacks and missing voter stays null',async()=>{
 const r=await loadAuthenticationInputs({...defaults(),loadVoter:()=>null,loadDevice:()=>{throw Error('device')},loadAssisted:()=>Promise.reject(Error('assisted'))});assert.deepEqual(r,{unifiedConfig:config,deviceDoc:null,assistedSession:null,voter:null});
});
test('each operation executes exactly once on successful requests',async()=>{
 const counts={};const ops=defaults();for(const k of Object.keys(ops)){const f=ops[k];ops[k]=(...args)=>{counts[k]=(counts[k]||0)+1;return f(...args)}}await loadAuthenticationInputs(ops);assert.deepEqual(counts,{loadConfig:1,loadVoter:1,loadDevice:1,loadAssisted:1});
});
test('AUTH-01 telemetry records overlapping reads and dependent offsets',async()=>{
 let now=0;const logs=[];const meter=createAuthLatency({enabled:true,clock:()=>now,emit:s=>logs.push(JSON.parse(s))});const c=deferred(),v=deferred();
 const p=loadAuthenticationInputs({loadConfig:()=>meter.measure('election_config',()=>c.promise),loadVoter:()=>meter.measure('voter_lookup',()=>v.promise),loadDevice:()=>meter.measure('device_tracking_read',()=>({})),loadAssisted:()=>meter.measure('assisted_device',()=>null)});
 await tick();now=100;c.resolve(config);await tick();now=150;v.resolve(null);await p;meter.finish(200,'returned');const stages=Object.fromEntries(logs[0].stages.map(s=>[s.stage,s]));assert.equal(stages.election_config.offset_ms,0);assert.equal(stages.voter_lookup.offset_ms,0);assert.equal(stages.device_tracking_read.offset_ms,100);assert.equal(stages.assisted_device.offset_ms,100);assert.equal(stages.voter_lookup.duration_ms,150);
});
