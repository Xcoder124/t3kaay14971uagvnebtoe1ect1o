// Repository-local ESM loader for running payment unit/integration tests on
// Node.js environments where optional dev/runtime package `hono` is not installed.
// Never used in production or Cloudflare Workers runtime.

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'hono/cookie') {
    return {
      shortCircuit: true,
      url: 'data:text/javascript,export function getCookie() { return undefined; }',
    };
  }
  return nextResolve(specifier, context);
}
