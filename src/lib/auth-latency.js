// AUTH-01: request-local, opt-in instrumentation. No external I/O except one log.
const STAGES = new Set(['request_body','login_rate_limit','network_rate_limit','captcha','account_lock','election_config','device_tracking_read','assisted_device','voter_lookup','password_verification','failed_login_record','failed_login_clear','security_event','device_tracking_write','session_read','queue_release','queue_join','session_write','jwt_generation']);
export function createAuthLatency({ enabled = false, clock = () => performance.now(), emit = line => console.log(line) } = {}) {
  const started = enabled ? clock() : 0;
  const stages = [];
  let finished = false;
  const round = n => Math.round(n * 100) / 100;
  async function measure(stage, operation) {
    if (!enabled || !STAGES.has(stage)) return operation();
    const start = clock();
    let outcome = 'resolved';
    try { return await operation(); }
    catch (error) { outcome = 'rejected'; throw error; }
    finally { stages.push({ stage, offset_ms: round(start - started), duration_ms: round(clock() - start), outcome }); }
  }
  function finish(status, outcome) {
    if (!enabled || finished) return;
    finished = true;
    try {
      emit(JSON.stringify({ event: 'auth_latency', schema: 1, endpoint: '/verify', status: Number.isInteger(status) ? status : null, outcome: outcome === 'threw' ? 'threw' : 'returned', total_ms: round(clock() - started), stages: stages.slice().sort((a,b) => a.offset_ms - b.offset_ms) }));
    } catch { /* telemetry must not change authentication outcome */ }
  }
  return { measure, finish };
}
export function withAuthLatency(handler, options = {}) {
  return async c => {
    const meter = createAuthLatency({ ...options, enabled: c.env?.AUTH_LATENCY_ENABLED === 'true' });
    try {
      const response = await handler(c, meter.measure);
      meter.finish(response.status, 'returned');
      return response;
    } catch (error) {
      // Global error handler determines final HTTP status; do not guess it here.
      meter.finish(null, 'threw');
      throw error;
    }
  };
}
