import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export function withReadTelemetry(fn) {
  const meter = { estimatedReads: 0, readRequests: 0, failedReadRequests: 0, aggregationRequests: 0, operations: {} };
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
    const response = await fetch(url, options);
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
