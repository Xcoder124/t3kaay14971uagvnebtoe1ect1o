import test from 'node:test';
import assert from 'node:assert/strict';
import {authRtdb} from '../src/lib/auth-rtdb.js';
const env={LVN_SECRET:'synthetic-test'};
function mock(){const records=new Map();let tail=Promise.resolve();return {records,clock:()=>1000,read:async(e,p)=>records.get(p)??null,transact(e,p,fn){const job=tail.then(()=>{const v=fn(records.get(p)??null);records.set(p,v);return v});tail=job.catch(()=>{});return job}}}
test('concurrent failures lock account; valid credentials denied',async()=>{const d=mock();await Promise.all(Array.from({length:5},()=>authRtdb(env,'account:a','failure',{},d)));assert.equal((await authRtdb(env,'account:a','success',{},d)).allowed,false);assert.equal((await authRtdb(env,'account:a','check',{},d)).lockedUntil,601000)});
test('rate policy preserves exact threshold under concurrent attempts',async()=>{const d=mock();const r=await Promise.all(Array.from({length:20},()=>authRtdb(env,'rate:a','rate',{max:15,windowMs:900000},d)));assert.equal(r.filter(x=>!x.limited).length,15)});
test('retry uses final decision rather than stale success',async()=>{const d=mock();d.transact=async(e,p,fn)=>{fn(null);fn({count:5,firstAt:1000,lockedUntil:601000})};assert.equal((await authRtdb(env,'account:a','success',{},d)).allowed,false)});
test('storage failure propagates',async()=>{const d=mock();d.transact=async()=>{throw Error('unavailable')};await assert.rejects(authRtdb(env,'account:a','success',{},d),/unavailable/)});
test('malformed state fails closed',async()=>{const d=mock();d.read=async()=>({count:0});await assert.rejects(authRtdb(env,'account:a','check',{},d),/Invalid stored/)});
test('paths hide raw identifiers and separate keys',async()=>{const d=mock();await authRtdb(env,'account:a','failure',{},d);await authRtdb(env,'rate:a','rate',{max:15,windowMs:900000},d);assert.equal(d.records.size,2);for(const k of d.records.keys())assert.match(k,/^authSecurityV1\/[a-f0-9]{64}$/)});
test('successful unlocked login clears failures',async()=>{const d=mock();await authRtdb(env,'account:a','failure',{},d);assert.equal((await authRtdb(env,'account:a','success',{},d)).allowed,true);assert.equal([...d.records.values()][0],null)});
