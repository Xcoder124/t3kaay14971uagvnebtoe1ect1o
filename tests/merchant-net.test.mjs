import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateSandboxQuote} from '../src/lib/merchant-net.js';
test('12% illustrative tax and standard USD fee',()=>{const q=estimateSandboxQuote(1000,1200,50);assert.equal(q.totalMinor,1247);assert.equal(q.netMinor,1000);});
test('zero tax',()=>assert.ok(estimateSandboxQuote(1000,0,50).netMinor>=1000));
test('free',()=>assert.equal(estimateSandboxQuote(0,1200,50).totalMinor,0));
test('invalid',()=>assert.throws(()=>estimateSandboxQuote(-1,1200,50)));
