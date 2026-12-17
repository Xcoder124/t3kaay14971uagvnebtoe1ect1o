import {createHash} from 'node:crypto'
import {stableStringify} from '../../src/lib/crypto.js'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {project,host,isolate} from './isolation.mjs'
import {withOAuthContext,firestoreList,firestoreGet} from '../../src/lib/firebase.js'
import {summarize} from './summarize.mjs'
const report=JSON.parse(readFileSync(process.argv[2]))
summarize(report)
const k=JSON.parse(readFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS))
assert.equal(k.project_id,project)
const env={FIREBASE_PROJECT_ID:project,FIREBASE_CLIENT_EMAIL:k.client_email,FIREBASE_PRIVATE_KEY:k.private_key,FIREBASE_DATABASE_URL:'https://'+host}
globalThis.fetch=isolate(report.id,globalThis.fetch)
await withOAuthContext(async()=>{
 const [votes,voters,heads,dashboard]=await Promise.all([firestoreList(env,'votes'),firestoreList(env,'voters'),firestoreList(env,'_meta'),firestoreGet(env,'aggregates/dashboard')])
 assert.equal(dashboard.electionId,report.id)
 assert.equal(dashboard.stats.voted,report.recorded)
 assert.equal(voters.length,6)
 assert.equal(voters.filter(v=>v.hasVoted&&v.votedElectionId===report.id).length,report.recorded)
 assert.equal(votes.length,report.recorded)
 for(const v of votes) assert.equal(v.hash,createHash("sha256").update(v.receipt+v.prevHash+stableStringify(v.selections)).digest("hex"))
 assert.equal(new Set(votes.map(v=>v.receipt)).size,votes.length)
 assert(votes.every(v=>v.electionId===report.id&&v.receipt===v._docId&&heads.some(h=>h._docId===v.shardId)))
 for(const h of heads){
  const chain=votes.filter(v=>v.shardId===h._docId).sort((a,b)=>a.sequence-b.sequence)
  assert.equal(chain.length,h.count)
  assert.equal(chain.at(-1).hash,h.hash)
  chain.forEach((v,i)=>{assert.equal(v.sequence,i+1);assert.equal(v.prevHash,i?chain[i-1].hash:'GENESIS_'+h._docId)})
 }
 console.log(report.suite,'matched ballots, distinct participants, dashboard and chain links',votes.length)
})
