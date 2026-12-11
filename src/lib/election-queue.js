import { validElectionId } from './election-scope.js';
import { rtdbGet, rtdbTransaction } from './firebase.js';

export const QUEUE_CAPACITY = 70;
const statuses = new Set(['active', 'waiting', 'done', 'expired']);
const pending = t => t.status === 'active' || t.status === 'waiting';
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function queuePath(id, grade) {
  if (!validElectionId(id) || !/^(?:[7-9]|1[0-2])$/.test(String(grade))) throw Error('INVALID_QUEUE_SCOPE');
  return `queueByElection/${id}/sessionG${grade}`;
}
function userKey(uid) {
  if (typeof uid !== 'string' || !/^[a-f0-9]{64}$/.test(uid)) throw Error('INVALID_QUEUE_OWNER');
  return uid;
}
function validatedQueue(current, electionId, grade) {
  if (current == null) return null;
  if (!isObject(current) || current.electionId !== electionId || String(current.grade) !== String(grade) ||
      !Number.isSafeInteger(current.lastPosition) || current.lastPosition < 0 ||
      (current.users != null && !isObject(current.users))) throw Error('INVALID_QUEUE_STATE');
  const positions = new Set();
  let active = 0;
  for (const [key, ticket] of Object.entries(current.users ?? {})) {
    userKey(key);
    if (!isObject(ticket) || ticket.electionId !== electionId || !Number.isSafeInteger(ticket.position) ||
        ticket.position < 1 || ticket.position > current.lastPosition || positions.has(ticket.position) ||
        !Number.isSafeInteger(ticket.expiresAtMs) || ticket.expiresAtMs <= 0 || !statuses.has(ticket.status)) {
      throw Error('INVALID_QUEUE_TICKET');
    }
    positions.add(ticket.position);
    if (ticket.status === 'active') active++;
  }
  if (active > QUEUE_CAPACITY) throw Error('QUEUE_CAPACITY_INVALID');
  return current;
}

// Only a successful RTDB ETag transaction publishes this state. A read-only
// status response cannot itself grant a new slot or change queue ownership.
export function evolveQueue(current, { electionId, grade, uid, action, expiresAtMs, now = Date.now() }) {
  queuePath(electionId, grade);
  if (!Number.isSafeInteger(now) || now < 0 || !['join', 'release', 'sweep'].includes(action)) throw Error('INVALID_QUEUE_ACTION');
  if (action !== 'sweep') userKey(uid);
  validatedQueue(current, electionId, grade);
  const state = structuredClone(current ?? { electionId, grade: String(grade), lastPosition: 0, users: {} });
  state.users ??= {};
  for (const ticket of Object.values(state.users)) {
    if (pending(ticket) && ticket.expiresAtMs <= now) ticket.status = 'expired';
  }
  if (action === 'join') {
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now) throw Error('QUEUE_SESSION_EXPIRED');
    const existing = state.users[uid];
    if (!existing) {
      if (state.lastPosition === Number.MAX_SAFE_INTEGER) throw Error('QUEUE_POSITION_EXHAUSTED');
      state.users[uid] = { electionId, position: ++state.lastPosition, status: 'waiting', expiresAtMs, joinedAt: now };
    } else if (!pending(existing)) {
      throw Error('QUEUE_TICKET_TERMINAL');
    }
    // A duplicate login cannot extend a ticket's original expiry.
  }
  if (action === 'release' && state.users[uid] && pending(state.users[uid])) state.users[uid].status = 'done';
  let free = QUEUE_CAPACITY - Object.values(state.users).filter(t => t.status === 'active').length;
  for (const t of Object.values(state.users).filter(t => t.status === 'waiting').sort((a, b) => a.position - b.position)) {
    if (free <= 0) break;
    t.status = 'active';
    free--;
  }
  state.maxActive = QUEUE_CAPACITY;
  state.activeCount = QUEUE_CAPACITY - free;
  return state;
}

export async function mutateQueue(env, options) {
  return rtdbTransaction(env, queuePath(options.electionId, options.grade), current => {
    if (current == null && options.action !== "join") return current;
    const next = evolveQueue(current, options);
    if (current && next.activeCount === current.activeCount && next.maxActive === current.maxActive &&
        next.lastPosition === current.lastPosition &&
        Object.keys(next.users).every(uid => next.users[uid].status === current.users?.[uid]?.status)) {
      return current;
    }
    return next;
  });
}

export function queueStatus(state, { electionId, grade, uid, now = Date.now() }) {
  queuePath(electionId, grade);
  userKey(uid);
  if (!Number.isSafeInteger(now) || now < 0) throw Error('INVALID_QUEUE_ACTION');
  const unavailable = { electionId, status: 'unavailable', position: null, activeCount: 0, maxActive: QUEUE_CAPACITY, ahead: null };
  if (state?.electionId !== electionId || String(state?.grade) !== String(grade)) return unavailable;
  // Do not admit a voter from a malformed or over-capacity stored queue.
  try { validatedQueue(state, electionId, grade); } catch { return unavailable; }
  const t = state.users?.[uid];
  if (!t) return unavailable;
  const activeCount = Object.values(state.users).filter(x => x.status === 'active' && x.expiresAtMs > now).length;
  const status = pending(t) && t.expiresAtMs <= now ? 'expired' : t.status;
  const ahead = Object.values(state.users).filter(x => x.status === 'waiting' && x.expiresAtMs > now && x.position < t.position).length;
  return { electionId, status, position: t.position, activeCount, maxActive: QUEUE_CAPACITY, ahead };
}

export async function readQueueStatus(env, options) {
  return queueStatus(await rtdbGet(env, queuePath(options.electionId, options.grade)), options);
}
