import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
const read=p=>JSON.parse(readFileSync(p))
const d=read('outcomes.json'), runs=read('verified.json').runs
test('archived outcome and linked vote count agree',()=>{
 const x=d['CB-004'],r=runs.find(y=>y.benchmark==='CB-004')
 assert(x.archiveElectionMatched)
 for(const n of [x.archiveBallotCount,x.archivedVoted,x.matchingVoterDocuments,x.matchingBallotDocuments,x.createdInWindow])assert.equal(n,r.linkedVoteTasks)
 assert(x.firstCreationMs>=Date.parse(r.window.start)&&x.lastCreationMs<Date.parse(r.window.end))
 assert.equal(x.qualified,false)
})
test('missing batch audit cannot establish registered count',()=>{
 assert.equal(d['CB-003'].verifiedRegistrations,null)
 assert.equal(d['CB-003'].successfulAddRequests,runs[2].breakdown.find(x=>x.route==='POST /admin/voters/add').n)
})
