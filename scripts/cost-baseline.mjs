// Read one normalized firestore_read_meter JSON object per line on stdin.
import { createInterface } from 'node:readline';
const completed = Number(process.argv[2]);
if (!Number.isSafeInteger(completed) || completed < 1) throw Error('Supply the independently confirmed ballot count');
const totals = {};
let events = 0;
for await (const line of createInterface({input: process.stdin})) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  if (row.event !== 'firestore_read_meter') continue;
  if (!row.resources) throw Error('Legacy meter found in baseline window');
  events++;
  const kind = row.method === 'BACKGROUND' ? 'backgroundTasks' : row.method === 'CRON' ? 'scheduledInvocations' : 'httpRequests';
  for (const [key, value] of Object.entries({...row.resources, estimatedReads: row.estimatedReads, [kind]: 1})) {
    totals[key] = (totals[key] || 0) + value;
  }
}
if (!events) throw Error('No resource meter events');
const perCompletedBallot = Object.fromEntries(Object.entries(totals).map(([key,value]) => [key,value/completed]));
console.log(JSON.stringify({completed,events,totals,perCompletedBallot}, null, 2));
