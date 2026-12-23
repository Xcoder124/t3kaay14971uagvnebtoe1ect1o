// AUTH-02: overlap only independent reads after CAPTCHA and account-lock checks.
// Keep election configuration authoritative and do not start assisted-device
// resolution (which may write) until configuration has resolved successfully.
export async function loadAuthenticationInputs({ loadConfig, loadVoter, loadDevice, loadAssisted }) {
  // Attach rejection handling immediately, including when configuration fails.
  const config = Promise.resolve().then(loadConfig);
  const voter = Promise.resolve().then(loadVoter).then(
    value => ({ ok: true, value }), error => ({ ok: false, error })
  );
  let unifiedConfig;
  try { unifiedConfig = await config; }
  catch (error) { await voter; throw error; }
  const device = Promise.resolve().then(() => loadDevice(unifiedConfig)).catch(() => null);
  const assisted = Promise.resolve().then(loadAssisted).catch(() => null);
  // Drain all started operations before returning/throwing so AUTH-01 can
  // report completed stages even on a failed voter read.
  const [deviceDoc, assistedSession, result] = await Promise.all([device, assisted, voter]);
  if (!result.ok) throw result.error;
  return { unifiedConfig, deviceDoc, assistedSession, voter: result.value };
}
