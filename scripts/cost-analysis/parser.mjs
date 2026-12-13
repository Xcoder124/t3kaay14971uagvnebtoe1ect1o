export function parseTelemetry(input) {
  const s = input.replace(/^\uFEFF/, '').trim();
  if (!s) throw new Error('Empty input');
  let rows;
  if (s.startsWith('[')) rows = JSON.parse(s);
  else {
    try { rows = [JSON.parse(s)]; }
    catch { rows = s.split(/\r?\n/).filter(x=>x.trim()).map((x,i)=>{try{return JSON.parse(x)}catch{throw new Error(`Invalid JSONL record ${i+1}`)}}); }
  }
  if (!Array.isArray(rows) || rows.some(x=>!x || typeof x !== 'object' || Array.isArray(x))) throw new Error('Expected object records');
  return rows;
}
