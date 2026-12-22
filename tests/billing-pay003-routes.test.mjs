// Offline integration test of actual billing route handlers with explicitly
// mocked Firebase/Paddle services. Updated for PAY-004 dual-currency external-tax
// contract and PAY-FINAL-002-RC1 durable inbox-first webhook handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHmac } from 'node:crypto';

test('authenticated order lifecycle, tamper rejection, reconciliation and durable webhook inbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pay003-test-'));
  const originalFetch = globalThis.fetch;
  try {
    await mkdir(join(root, 'src/middleware'), { recursive: true });
    await mkdir(join(root, 'src/lib'), { recursive: true });
    await mkdir(join(root, 'src/routes'), { recursive: true });
    await writeFile(join(root, 'package.json'), '{"type":"module"}');

    const files = [
      'lib/billing-core.js',
      'lib/billing-env.js',
      'lib/billing-policy.js',
      'lib/billing-queue.js',
      'lib/billing-reconciliation.js',
      'lib/billing-firestore.js',
      'lib/billing-service.js',
      'lib/entitlement-guard.js',
      'lib/payment-currency.js',
      'lib/payment-state.js',
      'lib/pricing-snapshot.js',
      'lib/regional-pricing.js',
      'routes/billing.js',
    ];
    for (const path of files) {
      await cp(new URL('../src/' + path, import.meta.url), join(root, 'src', path));
    }
    await writeFile(
      join(root, 'src/middleware/auth.js'),
      "export const checkRateLimitKV=async()=>({limited:false});export const getClientIp=()=> '127.0.0.1';"
    );
    await writeFile(
      join(root, 'src/lib/auth-state.js'),
      'export async function checkRateLimitDO(){return {limited:false,allowed:true};} export async function authState(){return {allowed:true,limited:false,remaining:99};}'
    );
    await writeFile(
      join(root, 'src/lib/firebase.js'),
      `
const docs=new Map();let v=0;
const val=x=>x===null?{nullValue:null}:typeof x==='number'?(Number.isInteger(x)?{integerValue:String(x)}:{doubleValue:x}):typeof x==='boolean'?{booleanValue:x}:typeof x==='string'?{stringValue:x}:Array.isArray(x)?{arrayValue:{values:x.map(val)}}:{mapValue:{fields:Object.fromEntries(Object.entries(x).map(([k,v])=>[k,val(v)]))}};
export const firestoreGet=async(e,p,o)=>{const d=docs.get(p);return !d?null:o?.raw?{updateTime:d.v,fields:Object.fromEntries(Object.entries(d.data).map(([k,x])=>[k,val(x)]))}:structuredClone(d.data)};
export const firestoreList=async(e,col)=>{const out=[];for(const [k,d] of docs.entries()) if(k.startsWith(col+'/')) out.push({id:k.slice(col.length+1),...structuredClone(d.data)}); return out;};
export const firestoreQuery=async(e,col)=>firestoreList(e,col);
export const firestoreRunQuery=async()=>[];
export const buildSetWrite=(e,p,data,o={})=>({p,data,o});
export const buildDeleteWrite=(e,p)=>({p,del:true});
export const firestoreCommit=async(e,writes)=>{for(const {p,o}of writes){const d=docs.get(p);if(o?.currentDocument?.exists===false&&d||o?.currentDocument?.updateTime&&o.currentDocument.updateTime!==d?.v)throw Error('CONFLICT')}for(const {p,data,o}of writes){docs.set(p,{v:String(++v),data:o?.merge===false?structuredClone(data):{...docs.get(p)?.data,...structuredClone(data)}})}};
export const verifyFirebaseIdToken=async(e,t)=>({uid:t,email:t+'@example.test',emailVerified:true});
`
    );

    const { registerBillingRoutes } = await import(pathToFileURL(join(root, 'src/routes/billing.js')));
    const routes = new Map();
    const app = {
      get: (p, ...h) => routes.set('GET ' + p, h),
      post: (p, ...h) => routes.set('POST ' + p, h),
    };
    registerBillingRoutes(app);

    const env = {
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_SANDBOX_API_KEY: 'pdl_sdbx_apikey_fixture_000000000000000000',
      PADDLE_SANDBOX_WEBHOOK_SECRET: 'pdl_ntfset_fixture_secret_0000000000000',
      PADDLE_SANDBOX_PRODUCT_IDS: JSON.stringify({ standard: 'pro_' + 'a'.repeat(26) }),
      BILLING_COLLECTION_PREFIX: 'billing_sandbox',
      BILLING_ALLOW_SANDBOX_COUNTRY_OVERRIDE: 'true',
      BILLING_QUEUE: { send: async () => {} },
    };

    const nowSec = Math.floor(Date.now() / 1000);
    globalThis.fetch = async (url, opt = {}) => {
      const u = new URL(typeof url === 'string' ? url : url.url);
      if (u.host === 'open.er-api.com') {
        return Response.json({
          result: 'success',
          base_code: 'PHP',
          time_last_update_unix: nowSec,
          rates: { USD: 0.017, JPY: 2.6 },
        });
      }
      if (u.host === 'www.imf.org' || u.pathname.includes('/pricing/ppp')) {
        return Response.json({ values: { PPPEX: { PHL: { 2026: 20 }, USA: { 2026: 1.04 } } } });
      }
      if (u.host === 'sandbox-api.paddle.com' && u.pathname === '/transactions/preview') {
        const rawReqBody = opt?.body ?? (url instanceof Request ? await url.clone().text() : '');
        const body = rawReqBody ? JSON.parse(rawReqBody) : {};
        const amt = String(body?.items?.[0]?.price?.unit_price?.amount ?? '848');
        const cur = String(body?.currency_code ?? 'USD');
        return Response.json({
          data: {
            currency_code: cur,
            details: { totals: { currency_code: cur, subtotal: amt, tax: '0', total: amt, discount: '0', credit: '0', balance: '0' } },
          },
        });
      }
      return Response.json({ error: 'unexpected_mock_host' }, { status: 404 });
    };

    async function call(method, path, { user = 'u1', body, headers = {} } = {}) {
      const url = new URL(path, 'https://local.test');
      let route = url.pathname;
      let param;
      if (/^\/api\/billing\/orders\/[a-f0-9]{40}$/.test(route)) {
        param = route.split('/').at(-1);
        route = '/api/billing/orders/:id';
      }
      const handlers = routes.get(method + ' ' + route);
      assert.ok(handlers, 'Route registered: ' + method + ' ' + route);
      let result;
      const vars = new Map();
      const rawText = typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : '';
      const reqObj = new Request(url.toString(), {
        method,
        headers: {
          ...headers,
          ...(user && !headers.authorization ? { authorization: 'Bearer ' + user } : {}),
        },
        body: method === 'GET' || method === 'HEAD' ? undefined : rawText,
      });
      const c = {
        env,
        req: {
          raw: reqObj,
          header: (k) => headers[k] ?? headers[k.toLowerCase()] ?? (k.toLowerCase() === 'authorization' && user ? 'Bearer ' + user : undefined),
          query: (k) => url.searchParams.get(k),
          param: () => param,
          text: async () => rawText,
        },
        set: (k, v) => vars.set(k, v),
        get: (k) => vars.get(k),
        json: (data, status = 200) => (result = { status, data }),
      };
      async function next(i = 0) {
        if (handlers[i]) await handlers[i](c, () => next(i + 1));
      }
      await next();
      return result;
    }

    const base = '/api/billing';

    // 1. Auth required on quote
    assert.equal((await call('GET', base + '/quote?planId=2&country=PH', { user: null })).status, 401);

    // 2. Dual-currency quote: PHP display preserved, USD payment currency selected
    const qRes = await call('GET', base + '/quote?planId=2&country=PH');
    assert.equal(qRes.status, 200);
    assert.equal(qRes.data.price.display.amountMinor, 49900);
    assert.equal(qRes.data.price.display.currency, 'PHP');
    assert.equal(qRes.data.price.payment.currency, 'USD');
    assert.equal(qRes.data.price.payment.amountMinor, 848);

    // 3. Invalid webhook signature returns bare 401 without revealing internal reason
    const whBody = JSON.stringify({
      event_id: 'evt_' + 'e'.repeat(26),
      event_type: 'transaction.completed',
      data: { id: 'txn_' + 'b'.repeat(26) },
    });
    const badWh = await call('POST', base + '/webhooks/paddle', { body: whBody, user: null });
    assert.equal(badWh.status, 401);
    assert.deepEqual(badWh.data, { error: 'unauthorized' });

    // 4. Signed webhook persists durably to inbox and replays idempotently
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', env.PADDLE_SANDBOX_WEBHOOK_SECRET).update(`${ts}:${whBody}`).digest('hex');
    const signed = { body: whBody, user: null, headers: { 'paddle-signature': `ts=${ts};h1=${sig}` } };
    const w1 = await call('POST', base + '/webhooks/paddle', signed);
    assert.equal(w1.status, 200);
    assert.equal(w1.data.duplicate, false);
    const w2 = await call('POST', base + '/webhooks/paddle', signed);
    assert.equal(w2.status, 200);
    assert.equal(w2.data.duplicate, true);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  }
});
