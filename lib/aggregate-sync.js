import { firestoreDocName } from './firebase.js';
import crypto from 'node:crypto';
const key = id => 'c_' + crypto.createHash('sha256').update(String(id)).digest('hex');
const positions = new Set(['president','vp','secretary','treasurer','auditor','pio','protocol','rep7','rep8','rep9','rep10','rep11','rep12']);
// REST field transforms are atomic and do not fetch the target document.
export function ballotAggregateWrite(env, {grade,selections}, delta) {
  grade=String(grade);
  if (!/^(?:[7-9]|1[0-2])$/.test(grade) || ![1,-1].includes(delta)) throw new Error('INVALID_AGGREGATE_DELTA');
  const paths=['stats.voted',`stats.grades.\`${grade}\`.voted`];
  for(const [p,raw] of Object.entries(selections)) {
    if(!positions.has(p)) throw new Error('INVALID_AGGREGATE_POSITION');
    for(const id of Array.isArray(raw)?raw:[raw]) {
      paths.push(`counterDeltas.${p}.${key(id)}.votes`,`counterDeltas.${p}.${key(id)}.breakdown.votes_${grade}`);
    }
  }
  if(new Set(paths).size!==paths.length) throw new Error('DUPLICATE_AGGREGATE_DELTA');
  return {transform:{document:firestoreDocName(env,'aggregates/dashboard'),fieldTransforms:[...paths.map(fieldPath=>({fieldPath,increment:{integerValue:String(delta)}})),{fieldPath:'updatedAt',setToServerValue:'REQUEST_TIME'}]},currentDocument:{exists:true}};
}
// Existing canonical rows are the baseline; deltas are never silently substituted for historical votes.
export function projectAggregate(aggregate,snapshot) {
  if(!aggregate || aggregate.electionId!==snapshot?.electionId || !snapshot?.payload || (!aggregate.aggregateCatalog && !aggregate.counterDeltas)) return aggregate;
  const baseline=aggregate.leaderboard||{};
  const leaderboard={};
  for(const [p,list] of Object.entries(snapshot.payload)) {
    const rows=new Map((baseline[p]||[]).map(r=>[String(r.id),r]));
    leaderboard[p]=list.map(c=>{
      const old=rows.get(String(c.id)); rows.delete(String(c.id));
      const d=aggregate.counterDeltas?.[p]?.[key(c.id)]||{};
      const breakdown={...old?.breakdown};
      for(const [g,n] of Object.entries(d.breakdown||{})) breakdown[g]=(breakdown[g]??0)+n;
      return {id:String(c.id),name:c.name||'',party:c.party||'',...(c.hash?{hash:c.hash}:{}),votes:(old?.votes??0)+(d.votes??0),breakdown};
    });
    leaderboard[p].push(...rows.values());
    leaderboard[p].sort((a,b)=>b.votes-a.votes||String(a.id).localeCompare(String(b.id)));
  }
  // Preserve unexpected delta entries so the independent comparator can flag them.
  for(const [p,entries] of Object.entries(aggregate.counterDeltas||{})) {
    const known=new Set((snapshot.payload[p]||[]).map(c=>key(c.id)));
    for(const [k,d] of Object.entries(entries)) if(!known.has(k)) {
      (leaderboard[p]??=[]).push({id:k,votes:d.votes,breakdown:d.breakdown||{}});
    }
  }
  for(const p of Object.keys(baseline)) if(!Object.hasOwn(leaderboard,p)) leaderboard[p]=baseline[p];
  return {...aggregate,leaderboard};
}
