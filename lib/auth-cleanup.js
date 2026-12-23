// Start cleanup only after verified credentials; join on every continuation exit.
// Cleanup is best effort at the call site, as before. No background work.
export async function withLoginCleanup(cleanup, proceed) {
  const pending = Promise.resolve().then(cleanup).then(
    () => ({ ok: true }), error => ({ ok: false, error })
  );
  try {
    return await proceed();
  } finally {
    const result = await pending;
    if (!result.ok) throw result.error;
  }
}
