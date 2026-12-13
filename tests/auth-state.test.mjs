import test from 'node:test';
import assert from 'node:assert/strict';
import {transition,AuthState,authState} from '../src/lib/auth-state.js';
test('five failures lock and success cannot clear active lock',()=>{let s;for(let i=0;i<5;i++)s=transition(s,'failure',100+i).state;assert.equal(transition(s,'success',110).result.allowed,false);assert.equal(transition(s,'check',110).result.lockedUntil,600104);});
test('expired lock permits success',()=>{assert.equal(transition({count:5,firstAt:0,lockedUntil:600000},'success',600000).state,null);});
test('rate threshold and reset',()=>{let s;for(let i=0;i<15;i++){const r=transition(s,'rate',0,15,900000);assert.equal(r.result.limited,false);s=r.state;}assert.equal(transition(s,'rate',1,15,900000).result.limited,true);assert.equal(transition(s,'rate',900000,15,900000).result.limited,false);});
test('missing binding fails closed',async()=>{await assert.rejects(authState({},'x','check'));});
test('serialized transaction mock retains concurrent failures',async()=>{let state, tail=Promise.resolve();const storage={transaction(fn){const p=tail.then(()=>fn({get:async()=>state,put:async(k,v)=>{state=v},delete:async()=>{state=undefined}}));tail=p.catch(()=>{});return p;}};const obj=new AuthState({storage});await Promise.all(Array.from({length:5},()=>obj.fetch(new Request('https://internal/',{method:'POST',body:JSON.stringify({action:'failure'})}))));assert.equal(state.count,5);assert.ok(state.lockedUntil>Date.now());});

import {withLoginPreflight} from '../src/lib/auth-preflight.js';
test('atomic preflight overlaps rate gate but still rejects active lock',async()=>{
 let release; const gate=new Promise(r=>{release=r}); let started=false;
 const result=withLoginPreflight({parallel:true,loadLock:async()=>{started=true;return 123},proceed:async readLock=>{await gate;return await readLock()?429:200}});
 await Promise.resolve(); assert.equal(started,true); release(); assert.equal(await result,429);
});
test('final atomic decision rejects lock acquired after speculative check',()=>{
 let s; assert.equal(transition(s,'check',100).result.lockedUntil,0);
 for(let i=0;i<5;i++)s=transition(s,'failure',101+i).state;
 assert.equal(transition(s,'success',110).result.allowed,false);
});
test('atomic preflight storage failure prevents authorization',async()=>{
 await assert.rejects(withLoginPreflight({parallel:true,loadLock:async()=>{throw Error('storage unavailable')},proceed:async readLock=>{await readLock();return 200}}),/storage unavailable/);
});
