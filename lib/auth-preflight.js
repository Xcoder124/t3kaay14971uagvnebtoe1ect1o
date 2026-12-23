// Speculative read only; never authorize until all existing gates pass.
export async function withLoginPreflight({ parallel, loadLock, proceed }) {
  let pending;
  const start = () => Promise.resolve().then(loadLock).then(
    value => ({ ok: true, value }), error => ({ ok: false, error })
  );
  if (parallel) pending = start();
  const readLock = async () => {
    const result = await (pending ??= start());
    if (!result.ok) throw result.error;
    return result.value;
  };
  try { return await proceed(readLock); }
  finally { if (pending) await pending; }
}
