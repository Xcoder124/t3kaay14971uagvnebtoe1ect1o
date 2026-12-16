import {test} from 'node:test';import assert from 'node:assert/strict';import {run,accounting} from './cb006.mjs';
import {fixture} from "./closure-fixture.mjs";
// Allow preparation requests to complete before the simulated deadline.
for(const [fault,stage] of [[null,null],['scope','preflight'],['chain','preflight'],['closure','CL-01'],['vote','CL-02'],['dashboard','CL-03'],['integrity','CL-05'],['meter','CL-06']])test(fault??'all six operations',async()=>{const {c,deps}=fixture(fault);const r=await run(c,deps);if(stage)assert.equal(r.error?.stage,stage);else{assert.equal(r.error,undefined);assert.equal(Object.values(r.checks).filter(Boolean).length,6);assert.equal(r.benchmarkAccepted,false);}});
test('duplicate telemetry rejected',()=>assert.throws(()=>accounting([],[{eventId:'x'},{eventId:'x'}])));
