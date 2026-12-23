import { createHmac } from 'node:crypto';
import { rtdbGet, rtdbTransaction } from './firebase.js';
import { transition } from './auth-state.js';

// Separate namespace; never fall back to weaker state on storage failure.
export async function authRtdb(env, key, action, extra = {}, deps = {}) {
  const { read = rtdbGet, transact = rtdbTransaction, clock = Date.now } = deps;
  if (!env.LVN_SECRET || !['check','success','failure','rate'].includes(action)) throw Error('Invalid auth state configuration');
  if (action === 'rate' && (![15,1000].includes(extra.max) || extra.windowMs !== 900000)) throw Error('Invalid rate policy');
  const path = 'authSecurityV1/' + createHmac('sha256', env.LVN_SECRET).update('auth-state:'+key).digest('hex');
  function evaluate(old) {
    if (old !== null && old !== undefined) {
      const fields = action === 'rate' ? ['count','until'] : ['count','firstAt','lockedUntil'];
      if (typeof old !== 'object' || fields.some(f => !Number.isSafeInteger(old[f]) || old[f]<0)) throw Error('Invalid stored auth state');
    }
    return transition(old, action, clock(), extra.max, extra.windowMs);
  }
  if (action === 'check') return evaluate(await read(env,path)).result;
  let decision;
  await transact(env,path,old => {
    const next = evaluate(old);
    decision = next.result;
    // No write needed for denied attempts or already-empty successful state.
    if (decision.limited || (action === 'success' && !decision.allowed) || (next.state === null && old === null)) return old;
    return next.state;
  }, 8);
  if (!decision) throw Error('Missing auth state decision');
  return decision;
}
