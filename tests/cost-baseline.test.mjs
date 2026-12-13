import test from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';
test('baseline deduplicates events and does not certify coverage',()=>{
 const row={event:'firestore_read_meter',schemaVersion:2,eventId:'a',method:'POST',route:'/vote',estimatedReads:5,resources:{firestoreWrites:5}};
 const result=spawnSync(process.execPath,['scripts/cost-baseline.mjs','1'],{input:JSON.stringify(row)+'\n'+JSON.stringify(row)+'\n',encoding:'utf8'});assert.equal(result.status,0,result.stderr);const out=JSON.parse(result.stdout);assert.equal(out.totals.estimatedReads,5);assert.equal(out.duplicateEvents,1);assert.equal(out.coverageVerified,false);assert.equal(out.byRoute['POST /vote'].events,1);
});
