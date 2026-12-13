import test from 'node:test';
import assert from 'node:assert/strict';
import {authRtdb} from '../src/lib/auth-rtdb.js';
import {sessionRecord,persistLoginSession} from '../src/lib/auth-session.js';
import {rtdbTransaction} from '../src/lib/firebase.js';
const env={LVN_SECRET:'synthetic',FIREBASE_DATABASE_URL:'https://synthetic.invalid',EBOTO_CACHE:{get:async()=> 'synthetic-token'}};
function transport(t, replies){let calls=[];t.mock.method(globalThis,'fetch',async(url,opts)=>{assert.equal(new URL(url).hostname,'synthetic.invalid');calls.push(opts);assert.ok(replies.length,'unexpected fetch');return replies.shift()});return calls;}
const get=(v,etag='"1"')=>Response.json(v,{headers:{ETag:etag}});
const conflict=()=>new Response('',{status:412});
test('real transaction helper retries CAS and preserves winning session',async t=>{const input={electionId:'synthetic',nowMs:2000,limitMs:5000};const winner=sessionRecord(null,{...input,nowMs:1000});const expected=sessionRecord(winner,input);const calls=transport(t,[get(null),conflict(),get(winner,'"2"'),Response.json(expected)]);assert.deepEqual(await rtdbTransaction(env,'test',v=>sessionRecord(v,input)),expected);assert.equal(calls[3].headers['If-Match'],'"2"');assert.equal(JSON.parse(calls[3].body).sessionExpiresAtMs,6000)});
test('CAS conflict with newly locked account denies credential success',async t=>{const calls=transport(t,[get({count:4,firstAt:1000,lockedUntil:0}),conflict(),get({count:5,firstAt:1000,lockedUntil:601000})]);assert.equal((await authRtdb(env,'synthetic','success',{}, {clock:()=>2000})).allowed,false);assert.equal(calls.length,3)});
test('contention exhaustion denies authentication',async t=>{transport(t,Array.from({length:8},()=>[get({count:1,firstAt:1000,lockedUntil:0}),conflict()]).flat());await assert.rejects(authRtdb(env,'synthetic','success',{}, {clock:()=>2000}),/contention/)});
test('missing ETag prevents session write',async t=>{const calls=transport(t,[Response.json(null)]);await assert.rejects(rtdbTransaction(env,'test',()=>({})),/ETag missing/);assert.equal(calls.length,1)});
test('RTDB quota failure does not return a session',async t=>{transport(t,[new Response('',{status:429})]);await assert.rejects(persistLoginSession({input:{electionId:'synthetic',nowMs:1000,limitMs:5000},track:()=>{},transact:fn=>rtdbTransaction(env,'test',fn)}),/429/)});
test('expired winning session cannot be renewed after conflict',async t=>{const input={electionId:'synthetic',nowMs:6000,limitMs:5000};const calls=transport(t,[get(null),conflict(),get(sessionRecord(null,{...input,nowMs:1000}))]);await assert.rejects(rtdbTransaction(env,'test',v=>sessionRecord(v,input)),/SESSION_EXPIRED/);assert.equal(calls.length,3)});
