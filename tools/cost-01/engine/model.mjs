export const REP = /^rep(?:[7-9]|1[0-2])$/;
export function selectionsFor(positions, grade, index) {
  const out = {};
  const eligible = Number(grade) >= 7 && Number(grade) <= 11 ? `rep${Number(grade)+1}` : null;
  const seen = new Set();
  for (const {position, options} of positions) {
    if (!position || seen.has(position) || !Array.isArray(options) || !options.length) throw Error('Invalid catalog');
    seen.add(position);
    const hashes = options.map(o=>o.hash).sort();
    if (hashes.some(h=>!(/^[a-f0-9]{64}$/.test(h))) || new Set(hashes).size!==hashes.length) throw Error('Invalid candidate hashes');
    if (REP.test(position) && position!==eligible) continue;
    const offset = index % hashes.length;
    out[position] = REP.test(position) && hashes.length>1 ? [hashes[offset],hashes[(offset+1)%hashes.length]] : hashes[offset];
  }
  if (!Object.keys(out).length) throw Error('Empty ballot');
  return out;
}
export function plan(count, mode, rate) {
  if (!Number.isSafeInteger(count) || count < 1) throw Error('Voter population must be a positive integer');
  if (mode === 'smoke') return {executor:'shared-iterations',vus:Math.min(2,count),iterations:count,maxDuration:'5m'};
  if (!['election','peak'].includes(mode)) throw Error('Invalid benchmark mode');
  if (!Number.isSafeInteger(rate) || rate < 1) throw Error('RATE_PER_MIN must be a positive integer');
  // End halfway between the last desired arrival and the next arrival.
  const intervalMs = 60000 / rate;
  const durationMs = Math.round((count - 0.5) * intervalMs);
  if (!Number.isSafeInteger(durationMs) || durationMs < 1 || intervalMs < 2) throw Error('Rate or duration exceeds millisecond scheduling precision');
  return {executor:'constant-arrival-rate',rate,timeUnit:'1m',duration:`${durationMs}ms`,preAllocatedVUs:Math.min(count,Math.ceil(rate*3)),maxVUs:Math.min(count,Math.ceil(rate*6)),gracefulStop:'8m'};
}

export function canonicalString(value) {
  function normalize(v) {
    if (Array.isArray(v)) return v.map(normalize).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalize(v[k])]));
    return v;
  }
  return JSON.stringify(normalize(value));
}
