import { Buffer } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export function withReadTelemetry(fn) {
  const meter = { schemaVersion: 2, eventId: crypto.randomUUID(), parentEventId: storage.getStore()?.eventId || null, estimatedReads: 0, readRequests: 0, failedReadRequests: 0, aggregationRequests: 0, operations: {}, resources: {} };
  return storage.run(meter, () => fn(meter));
}
export function recordEstimatedReads(n) {
  const meter = storage.getStore();
  if (meter) meter.estimatedReads += n;
}
export async function trackedRead(operation, url, options) {
  const meter = storage.getStore();
  const bucket = meter && (meter.operations[operation] ||= { requests: 0, failures: 0 });
  if (meter) {
    meter.readRequests++;
    bucket.requests++;
    if (operation === 'count') { meter.aggregationRequests++; countResource('firestoreAggregationBillingUnknown'); }
  }
  try {
    const response = await trackedFetch(url, options);
    if (!response.ok && !(operation === 'get' && response.status === 404) && meter) {
      meter.failedReadRequests++; bucket.failures++;
    }
    return response;
  } catch (error) {
    if (meter) { meter.failedReadRequests++; bucket.failures++; }
    throw error;
  }
}
export function logReadTelemetry(meter, method, route, status, started) {
  console.log(JSON.stringify({ event: 'firestore_read_meter', method, route, status, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, ...meter, estimateOnly: true }));
}

export function countResource(name, amount = 1) {
  const resources = storage.getStore()?.resources;
  if (resources) resources[name] = (resources[name] || 0) + amount;
}

function serviceOf(input) {
  try {
    const host = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname;
    if (host === 'firestore.googleapis.com') return 'firestore';
    if (host.endsWith('.firebaseio.com') || host.endsWith('.firebasedatabase.app')) return 'rtdb';
    if (host === 'identitytoolkit.googleapis.com' || host === 'securetoken.googleapis.com') return 'firebaseAuth';
    if (host === 'oauth2.googleapis.com') return 'oauth';
    if (host === 'monitoring.googleapis.com') return 'monitoring';
    if (host === 'challenges.cloudflare.com') return 'turnstile';
    return 'other';
  } catch { return 'other'; }
}
export async function trackedFetch(...args) {
  const service = serviceOf(args[0]);
  countResource('externalFetchAttempts');
  countResource(service + '.fetchAttempts');
  try {
    const response = await fetch(...args);
    countResource(service + '.http.' + response.status);
    return response;
  } catch (error) {
    countResource(service + '.transportFailures');
    throw error;
  }
}
export function bindingCall(binding, service, operation, ...args) {
  const key = service + '.' + operation;
  countResource(key);
  try {
    const result = binding[operation](...args);
    if (result && typeof result.then === 'function') return result.then(value => {
      countResource(key + '.success');
      if (operation === 'get') countResource(key + (value == null ? '.miss' : '.hit'));
      return value;
    }, error => { countResource(key + '.failure'); throw error; });
    countResource(key + '.success');
    if (operation === 'get') countResource(key + (result == null ? '.miss' : '.hit'));
    return result;
  } catch (error) { countResource(key + '.failure'); throw error; }
}

export async function rtdbFetch(url, options) {
  countResource('rtdbRequests');
  countResource('rtdb.method.' + (options?.method || 'GET')); 
  if (options?.body) countResource('rtdbRequestBodyBytes', Buffer.byteLength(options.body));
  const response = await trackedFetch(url, options);
  const length = response.headers.get('content-length');
  if (length === null) countResource('rtdbResponsesWithoutLength');
  else if (/^\d+$/.test(length)) countResource('rtdbDeclaredResponseBytes', Number(length));
  return response;
}

export async function readRtdbJson(response) {
  const text = await response.text();
  countResource('rtdbConsumedBodyBytes', Buffer.byteLength(text));
  return JSON.parse(text);
}

export function measureBackground(route, task) {
  const start = Date.now();
  return withReadTelemetry(async meter => {
    let status = 200;
    try { return await task(); }
    catch (error) { status = 500; throw error; }
    finally { logReadTelemetry(meter, 'BACKGROUND', route, status, start); }
  });
}
export function currentCostMeter(){return storage.getStore()}
