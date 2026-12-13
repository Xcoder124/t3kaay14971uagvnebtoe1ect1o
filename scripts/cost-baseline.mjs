// Read one normalized firestore_read_meter JSON object per line on stdin.
import { createInterface } from 'node:readline';
const completed = Number(process.argv[2]);
if (!Number.isSafeInteger(completed) || completed < 1) throw Error('Supply the independently confirmed ballot count');
const totals = {};
let events = 0;
const seen = new Set();
const byRoute = {};
let duplicateEvents = 0;
for await (const line of createInterface({input: process.stdin})) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  if (row.event !== 'firestore_read_meter') continue;
  if (!row.resources) throw Error('Legacy meter found in baseline window');
  if (row.schemaVersion !== 2 || !row.eventId) throw Error("Schema v2 event required");
  if (seen.has(row.eventId)) { duplicateEvents++; continue; }
  seen.add(row.eventId);
  events++;
  const routeKey = row.method + " " + row.route;
  const route = byRoute[routeKey] ||= {events:0, totals:{}};
  route.events++;
  const kind = row.method === 'BACKGROUND' ? 'backgroundTasks' : row.method === 'CRON' ? 'scheduledInvocations' : 'httpRequests';
  for (const [key, value] of Object.entries({...row.resources, estimatedReads: row.estimatedReads, [kind]: 1})) {
    if (!Number.isFinite(value) || value < 0) throw Error("Invalid resource counter");
    totals[key] = (totals[key] || 0) + value;
    route.totals[key] = (route.totals[key] || 0) + value;
  }
}
if (!events) throw Error('No resource meter events');
const perCompletedBallot = Object.fromEntries(Object.entries(totals).map(([key,value]) => [key,value/completed]));
console.log(JSON.stringify({completed,events,duplicateEvents,totals,byRoute,perCompletedBallot,coverageVerified:false,estimateOnly:true}, null, 2));
