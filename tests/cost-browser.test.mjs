import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../frontend/public/cost-observer.js',import.meta.url),'utf8');
test('local observer aggregates without retaining URLs or identifiers',()=>{
 const module={exports:{}};vm.runInNewContext(source,{module,URL});const m=module.exports.createObserver('https://api.example','https://site.example');
 m.add({name:'https://api.example/secret?token=private',initiatorType:'fetch',transferSize:42,decodedBodySize:12});m.add({name:'https://x.firebaseio.com/private.json',initiatorType:'xmlhttprequest',transferSize:0});const r=m.snapshot();assert.equal(r.entries,2);assert.equal(r.totals['workerOrigin.fetch'].reportedTransferBytes,42);assert.equal(r.totals['rtdb.xmlhttprequest'].zeroTransferEntries,1);assert.ok(!JSON.stringify(r).includes('private'));
});
test('observer is disabled without explicit query opt-in',()=>{const window={location:{search:'',origin:'https://site.example'},PerformanceObserver:class{constructor(){throw Error('must not initialize');}}};vm.runInNewContext(source,{window,URLSearchParams});assert.equal(window.EBOTO_COST,undefined);});
