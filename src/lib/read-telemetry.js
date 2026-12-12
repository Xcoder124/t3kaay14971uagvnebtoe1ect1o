import { Buffer } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export function withReadTelemetry(fn) {
  const meter = { estimatedReads: 0, readRequests: 0, failedReadRequests: 0, aggregationRequests: 0, operations: {}, resources: {} };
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
    if (operation === 'count') meter.aggregationRequests++;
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
  console.log(JSON.stringify({ event: 'firestore_read_meter', method, route, status, durationMs: Date.now() - started, ...meter, estimateOnly: true }));
}

export function countResource(name, amount = 1) {
  const resources = storage.getStore()?.resources;
  if (resources) resources[name] = (resources[name] || 0) + amount;
}

export function trackedFetch(...args) {
  countResource('externalFetchAttempts');
  return fetch(...args);
}

export function bindingCall(binding, service, operation, ...args) {
  countResource(service + '.' + operation);
  return binding[operation](...args);
}

export async function rtdbFetch(url, options) {
  countResource('rtdbRequests');
  if (options?.body) countResource('rtdbRequestBodyBytes', Buffer.byteLength(options.body));
  const response = await trackedFetch(url, options);
  const length = response.headers.get('content-length');
  if (length === null) countResource('rtdbResponsesWithoutLength');
  else if (/^\d+$/.test(length)) countResource('rtdbDeclaredResponseBytes', Number(length));
  return response;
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
