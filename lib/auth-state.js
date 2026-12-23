import { bindingCall } from "./read-telemetry.js";
// Per-key durable state. No public Worker route exposes this object.
export function transition(state, action, now, max = 0, windowMs = 0) {
  if (action === 'rate') {
    const s = state && now < state.until ? {...state} : {count:0,until:now+windowMs};
    if (s.count >= max) return {state:s,result:{limited:true}};
    s.count++;
    return {state:s,result:{limited:false}};
  }
  const s = state && (now-state.firstAt <= 900000 || state.lockedUntil > now) ? {...state} : {count:0,firstAt:now,lockedUntil:0};
  const locked = s.lockedUntil > now;
  if (action === 'check') return {state:s,result:{lockedUntil:locked?s.lockedUntil:0}};
  if (action === 'success') return locked ? {state:s,result:{allowed:false}} : {state:null,result:{allowed:true}};
  if (action !== 'failure') throw Error('Invalid authentication action');
  if (!locked) {s.count++; if(s.count>=5) s.lockedUntil=now+600000;}
  return {state:s,result:{allowed:false,lockedUntil:s.lockedUntil}};
}
export class AuthState {
  constructor(ctx) {this.ctx=ctx;}
  async fetch(request) {
    const {action,max,windowMs}=await request.json();
    const allowedBillingRate = action === 'rate' && (
      ([15, 1000].includes(max) && windowMs === 900000) ||
      (Number.isInteger(max) && max >= 1 && max <= 120 && Number.isInteger(windowMs) && windowMs >= 10000 && windowMs <= 3600000)
    );
    if (!['check','success','failure','rate'].includes(action) || (action==='rate' && !allowedBillingRate)) return new Response(null,{status:400});
    const result=await this.ctx.storage.transaction(async tx=>{
      const old=await tx.get('state');
      const next=transition(old,action,Date.now(),max,windowMs);
      if(next.state===null) {if(old) await tx.delete('state');}
      else if(action!=='check') await tx.put('state',next.state);
      return next.result;
    });
    return Response.json(result);
  }
}
export async function authState(env,key,action,extra={}) {
  if (!env.AUTH_STATE) throw Error('Authentication state unavailable');
  const id=env.AUTH_STATE.idFromName(key);
  const r=await bindingCall(env.AUTH_STATE.get(id),'durableObject','fetch','https://auth-state.internal/',{method:'POST',body:JSON.stringify({action,...extra})});
  if(!r.ok) throw Error('Authentication state unavailable');
  return r.json();
}
