import test from 'node:test'
import assert from 'node:assert/strict'
import {planEmptyTest} from '../tools/live-cb003/rollover.mjs'
const electionId='Test123456',_updateTime='2026-12-16T20:00:00.000Z'
const env={CB003_TEST_ELECTION:electionId,FIREBASE_PROJECT_ID:'e-boto-tcihs-630f1',FIREBASE_DATABASE_URL:'https://e-boto-tcihs-630f1-default-rtdb.asia-southeast1.firebasedatabase.app'}
const s={readTime:_updateTime,snapshotComplete:true,scope:{electionId,_updateTime,isLive:false,isMockElection:false,isQueue:false,schedule:{voting:{formallyClosed:true}}},
control:{electionId,_docId:electionId,_updateTime,mode:'CLOSED',schemaVersion:1,revision:2},
aggregate:{_updateTime,electionId,stats:{total:1,voted:0}},records:[{electionId:'Past123456'}],heads:[],voters:[{_docId:'one',grade:9,hasVoted:false,_updateTime}],candidateSnapshot:null,institutionProfile:null}
test('only archive, setup and audit mutations',()=>{
 const {writes}=planEmptyTest(env,s,null,1,'test')
 assert.ok(writes.some(w=>w.verify?.endsWith('/voters/one')&&w.currentDocument.updateTime===_updateTime))
 assert.ok(writes.some(w=>w.verify?.endsWith('/published_results/'+electionId)&&w.currentDocument.exists===false))
 for(const w of writes)if(!w.verify)assert.match(w.update.name,/documents\/(election_baseline_archives|settings|aggregates|admin_audit|election_controls)\//)
 assert.equal(writes.find(w=>w.update?.name.endsWith('/settings/electionStatus')).update.fields.isLive.booleanValue,false)
})
for(const [name,change] of Object.entries({
 project:a=>a[0].FIREBASE_PROJECT_ID='other',scope:a=>a[0].CB003_TEST_ELECTION='Past123456',sessions:a=>a[2]={one:{}},count:a=>a[3]=2,
 live:a=>a[1].scope.isLive=true,open:a=>a[1].control.mode='OPEN',vote:a=>a[1].records.push({electionId}),head:a=>a[1].heads.push({electionId,count:1}),partial:a=>a[1].snapshotComplete=false,
 voter:a=>a[1].voters[0].votedElectionId=electionId
}))test('reject '+name,()=>{const a=structuredClone([env,s,null,1,'test']);change(a);assert.throws(()=>planEmptyTest(...a))})
