// PAY-005: sandbox-only pricing estimate; no settlement guarantee.
export function estimateSandboxQuote(targetMinor, taxBps, fixedFeeMinor) {
  for (const n of [targetMinor,taxBps,fixedFeeMinor]) if (!Number.isSafeInteger(n)||n<0) throw Error('INVALID_ESTIMATE');
  if (targetMinor===0) return {subtotalMinor:0,taxMinor:0,totalMinor:0,feeMinor:0,netMinor:0};
  if(taxBps>10000) throw Error('INVALID_ESTIMATE');
  const target=BigInt(targetMinor), fixed=BigInt(fixedFeeMinor), tax=BigInt(taxBps);
  const ceil=(a,b)=>(a+b-1n)/b;
  let subtotal=ceil((target+fixed)*200000n,200000n-10000n-tax);
  const calculate=s=>{const t=(s*tax+5000n)/10000n;const total=s+t;const fee=ceil(total,20n)+fixed;return [s,t,total,fee,s-fee]};
  while(calculate(subtotal)[4]<target) subtotal++;
  while(subtotal>0n&&calculate(subtotal-1n)[4]>=target) subtotal--;
  const values=calculate(subtotal).map(Number);
  if(!values.every(Number.isSafeInteger)) throw Error('INVALID_ESTIMATE');
  const [subtotalMinor,taxMinor,totalMinor,feeMinor,netMinor]=values;
  return {subtotalMinor,taxMinor,totalMinor,feeMinor,netMinor};
}
