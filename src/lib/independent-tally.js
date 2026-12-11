// Pure, read-only reconstruction. No storage, clocks, caches or publication.
const positions = ['president','vp','secretary','treasurer','auditor','pio','protocol', ...Array.from({length:6},(_,i)=>`rep${i+7}`)];
const validId = id => typeof id === 'string' && /^[A-Za-z0-9]{10}$/.test(id);
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
const idOf = x => typeof x === 'string' && x.length ? x : Number.isSafeInteger(x) ? String(x) : null;
const own = (x,k) => Object.prototype.hasOwnProperty.call(x,k);

export function reconstructTally({electionId, records, candidateSnapshot}) {
  if (!validId(electionId) || !Array.isArray(records)) throw new TypeError('Invalid tally scope or records');
  const issues = Object.create(null);
  const flag = code => { issues[code] = (issues[code] || 0) + 1; };
  const catalog = new Map();
  const payload = candidateSnapshot?.payload;
  if (!obj(payload)) flag('CANDIDATE_CATALOG_MISSING');
  else for (const [position, list] of Object.entries(payload)) {
    if (!positions.includes(position) || !Array.isArray(list)) { flag('INVALID_CATALOG_POSITION'); continue; }
    const rows = new Map();
    catalog.set(position,rows);
    for (const candidate of list) {
      const id = idOf(candidate?.id);
      if (id === null || rows.has(id)) { flag('INVALID_OR_DUPLICATE_CANDIDATE'); continue; }
      rows.set(id,{id,votes:0,breakdown:{}});
    }
  }
  if (![...catalog.values()].some(rows=>rows.size)) flag('EMPTY_CANDIDATE_CATALOG');
  const catalogBound = candidateSnapshot?.electionId === electionId;
  if (!catalogBound) flag('CANDIDATE_SCOPE_UNVERIFIED');
  const ballots = new Map(), revocations = [], seenDocs = new Set(), seenSequences = new Set();
  let historicalCount=0, unclassifiedCount=0, currentCount=0;
  for (const r of records) {
    if (!validId(r?.electionId)) { unclassifiedCount++; continue; }
    if (r.electionId !== electionId) { historicalCount++; continue; }
    currentCount++;
    if (typeof r._docId !== 'string' || !r._docId || seenDocs.has(r._docId)) { flag('INVALID_OR_DUPLICATE_DOCUMENT'); continue; }
    seenDocs.add(r._docId);
    if (typeof r.shardId !== 'string' || !new RegExp(`^chain_${electionId}_shard_(?:[0-5][0-9]|6[0-3])$`).test(r.shardId) || !Number.isSafeInteger(r.sequence) || r.sequence<1) { flag('INVALID_LEDGER_METADATA'); continue; }
    const seq = `${r.shardId}:${r.sequence}`;
    if (seenSequences.has(seq)) flag('DUPLICATE_SEQUENCE');
    seenSequences.add(seq);
    if (r.type === 'REVOCATION') { revocations.push(r); continue; }
    if (r.type !== undefined && r.type !== 'BALLOT') { flag('UNKNOWN_RECORD_TYPE'); continue; }
    if (!hex(r.receipt) || r._docId !== r.receipt || ballots.has(r.receipt)) { flag('INVALID_OR_DUPLICATE_RECEIPT'); continue; }
    ballots.set(r.receipt,r);
  }
  if (unclassifiedCount) flag('UNCLASSIFIED_RECORDS');
  const revoked = new Set();
  for (const r of revocations) {
    const target = ballots.get(r.targetReceipt);
    if (!hex(r.targetReceipt) || !target || target.shardId !== r.shardId || target.sequence >= r.sequence || revoked.has(r.targetReceipt)) { flag('INVALID_REVOCATION'); continue; }
    revoked.add(r.targetReceipt);
  }
  let countedBallots=0, invalidBallots=0;
  const gradeTotals = {};
  for (const [receipt,r] of ballots) {
    const grade = String(r.grade);
    const selections = r.selections;
    let valid = /^[7-9]$|^1[0-2]$/.test(grade) && obj(selections);
    const chosen = [];
    if (valid) {
      const allowedRep = Number(grade)<12 ? `rep${Number(grade)+1}` : null;
      for (const position of Object.keys(selections)) {
        if (!catalog.has(position) || (position.startsWith('rep') && position!==allowedRep)) valid=false;
      }
      for (const [position,rows] of catalog) {
        if (position.startsWith('rep') && position!==allowedRep) continue;
        if (!rows.size) { if (own(selections,position)) valid=false; continue; }
        if (!own(selections,position)) { valid=false; continue; }
        const raw=selections[position];
        const ids=(Array.isArray(raw)?raw:[raw]).map(idOf);
        const expected=position.startsWith('rep')?Math.min(2,rows.size):1;
        if (ids.length!==expected || new Set(ids).size!==ids.length || ids.some(id=>!rows.has(id))) { valid=false; continue; }
        for (const id of ids) chosen.push(rows.get(id));
      }
    }
    if (!valid) { invalidBallots++; flag('INVALID_BALLOT_SELECTIONS'); continue; }
    if (revoked.has(receipt)) continue;
    countedBallots++;
    gradeTotals[grade]=(gradeTotals[grade]||0)+1;
    for (const row of chosen) { row.votes++; const key=`votes_${grade}`; row.breakdown[key]=(row.breakdown[key]||0)+1; }
  }
  const leaderboard=Object.fromEntries([...catalog].map(([p,rows])=>[p,[...rows.values()]]));
  return {electionId, status:Object.keys(issues).length?'INCOMPLETE':'RECONSTRUCTED', issues, currentCount,historicalCount,unclassifiedCount, revocationCount:revocations.length,validRevocations:revoked.size,activeBallots:ballots.size-revoked.size,countedBallots,invalidBallots,gradeTotals,leaderboard, chainVerified:false};
}

// Compare exact candidate IDs and counts, not ordering, labels or total alone.
export function compareTally(tally, aggregate) {
  const discrepancies=[];
  const add=(code,details={})=>discrepancies.push({code,...details});
  if (aggregate?.electionId!==tally.electionId) add('AGGREGATE_SCOPE_MISMATCH');
  if (aggregate?.stats?.voted!==tally.countedBallots) add('BALLOT_COUNT_MISMATCH',{expected:tally.countedBallots,actual:count(aggregate?.stats?.voted)?aggregate.stats.voted:null});
  const actual=aggregate?.leaderboard;
  if (!obj(actual)) add('AGGREGATE_LEADERBOARD_MISSING');
  else {
    for (const p of new Set([...Object.keys(tally.leaderboard),...Object.keys(actual)])) {
      const expected=tally.leaderboard[p];
      if (!own(tally.leaderboard,p) || !Array.isArray(actual[p])) { add('POSITION_MISMATCH',{position:p}); continue; }
      const rows=new Map();
      for (const r of actual[p]) { const id=idOf(r?.id); if (id===null || rows.has(id)) add('INVALID_AGGREGATE_ROW',{position:p}); else rows.set(id,r); }
      for (const row of expected) {
        const stored=rows.get(row.id); rows.delete(row.id);
        if (!stored || stored.votes!==row.votes) add('CANDIDATE_COUNT_MISMATCH',{position:p,candidateId:row.id,expected:row.votes,actual:count(stored?.votes)?stored.votes:null});
        if (!stored) continue;
        const b=stored.breakdown;
        if (!obj(b)) { add('BREAKDOWN_MISSING',{position:p,candidateId:row.id}); continue; }
        for (const key of new Set([...Object.keys(row.breakdown),...Object.keys(b)])) {
          if (!/^votes_(?:[7-9]|1[0-2])$/.test(key) || (row.breakdown[key]||0)!==(own(b,key)?b[key]:0)) add('GRADE_BREAKDOWN_MISMATCH',{position:p,candidateId:row.id,gradeKey:key});
        }
      }
      if (rows.size) add('UNEXPECTED_CANDIDATES',{position:p,count:rows.size});
    }
  }
  const grades=aggregate?.stats?.grades;
  if (!obj(grades)) add('AGGREGATE_GRADES_MISSING');
  else for (const grade of new Set([...Object.keys(tally.gradeTotals),...Object.keys(grades)])) {
    if ((tally.gradeTotals[grade]||0)!==(own(grades,grade)?grades[grade]?.voted:0)) add('GRADE_PARTICIPATION_MISMATCH',{grade});
  }
  return {status:tally.status!=='RECONSTRUCTED'?'INCOMPLETE':discrepancies.length?'MISMATCH':'MATCH', discrepancies, chainVerified:false};
}
