import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { HydroClient, Transport } from '../src/hydro/client';
import { parseHistory, parseRecord, CPP20, ORIGIN } from '../src/hydro/protocol';
import { AuthService } from '../src/services/auth-service';
import { Receipt, SubmissionService } from '../src/services/submission-service';
import { parseProblem } from '../src/parsing/problem';

const pdoc = { docId: 45, pid: 'CSP201312A', title: 'Example', domainId: 'system', config: { langs: [CPP20] } };
const problem = parseProblem({ pdoc });
const rid = '1234567890abcdef12345678';
const row = { _id: rid, pid: 45, uid: 7, domainId: 'system', score: 0, status: 2 };
const account = { current: { _id: 7, uname: 'fixture' } };
const login = { url: '/login?redirect=%2Frecord' };
const signal = new AbortController().signal;
const cookie = 'sid=mock-session; Path=/; HttpOnly; Secure';

class Secrets {
  value?: string;
  async get() { return this.value; }
  async store(_key: string, value: string) { this.value = value; }
  async delete() { this.value = undefined; }
}

test('local HTTP server: login, save session, restore, public isolation, history, logout', async t => {
  const paths: string[] = [];
  const seen: Array<string | undefined> = [];
  const diagnostics: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, ORIGIN);
    paths.push(req.method + ' ' + url.pathname);
    seen.push(req.headers.cookie);
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.accept !== 'application/json' || url.searchParams.get('json') !== '1') {
      res.writeHead(400).end();
    } else if (url.pathname === '/login') {
      if (req.method === 'GET') res.end(JSON.stringify({ builtInLogin: true }));
      else {
        res.setHeader('Set-Cookie', cookie);
        res.end(JSON.stringify({ url: '/' }));
      }
    } else if (url.pathname === '/p/CSP201312A') res.end(JSON.stringify({ pdoc }));
    else if (!req.headers.cookie) res.end(JSON.stringify(login));
    else if (url.pathname === '/logout') {
      res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
      res.end(JSON.stringify({ url: '/' }));
    } else if (url.pathname === '/record' && url.searchParams.get('uidOrName') === '7') {
      res.end(JSON.stringify({ page: 1, rdocs: [row] }));
    } else res.end(JSON.stringify(account));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const secrets = new Secrets();
  const auth = new AuthService(secrets, {
    transport: (url, init) => fetch(url.replace(ORIGIN, 'http://127.0.0.1:' + port), init),
    diagnostic: line => diagnostics.push(line),
  });
  assert.equal((await auth.login('fixture', 'mock-password')).uid, 7);
  assert.ok(secrets.value?.includes('mock-session'));
  assert.ok(!secrets.value?.includes('mock-password'));
  auth.close();
  await auth.restore();
  const { client } = auth.require();
  assert.equal((await client.problem(pdoc.pid)).docId, 45);
  assert.equal((await client.history(7, 1))[0]?.score, 0);
  await auth.logout();
  assert.equal(secrets.value, undefined);
  assert.equal(auth.current, undefined);
  assert.equal(seen[paths.indexOf('GET /p/CSP201312A')], undefined);
  assert.equal(seen[paths.indexOf('GET /record')], 'sid=mock-session');
  assert.doesNotMatch(diagnostics.join(' '), /fixture|mock-|Cookie|uidOrName|CSP201312A/);
});

test('200 login redirect, malformed JSON, foreign redirects, auth and HTTP errors', async () => {
  const cases: [Response, string][] = [
    [Response.json(login), 'auth'], [Response.json({}), 'protocol'],
    [new Response('<html/>'), 'protocol'], [new Response('', { status: 429 }), 'limited'],
    [new Response('', { status: 403 }), 'forbidden'], [new Response('', { status: 503 }), 'offline'],
    [Response.redirect('https://example.org/'), 'protocol'],
  ];
  for (const [response, kind] of cases) {
    const client = new HydroClient({ transport: async (_, init) => {
      assert.equal(init.redirect, 'manual');
      return response;
    } });
    await assert.rejects(client.verify(), { kind });
  }
  const expired = new Secrets();
  expired.value = '{"cookies":[]}';
  const auth = new AuthService(expired, { transport: async () => Response.json(login) });
  await assert.rejects(auth.restore(), { kind: 'auth' });
  assert.equal(expired.value, undefined);
});

test('failed login never saves cookies or prints server errors', async () => {
  const store = new Secrets();
  const auth = new AuthService(store, { transport: async (_, init) =>
    Response.json(init.method === 'POST' ? { error: { name: 'UserLoginError' } } : { builtInLogin: true }) });
  await assert.rejects(auth.login('n', 'p'), { kind: 'credentials' });
  assert.equal(store.value, undefined);
  assert.equal(auth.current, undefined);
});

async function setup(post: Transport, options: object = { [CPP20]: 'C++' }) {
  const calls: string[] = [];
  const diagnostics: string[] = [];
  const store = new Secrets();
  const auth = new AuthService(store, { diagnostic: s => diagnostics.push(s), transport: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(init.method + ' ' + path);
    if (path === '/login') return Response.json({ builtInLogin: true }, { headers: { 'Set-Cookie': cookie } });
    if (path.includes('preference')) return Response.json(account);
    if (path.startsWith('/record/')) return Response.json({ rdoc: row });
    if (init.method === 'POST') return post(url, init);
    return Response.json({ pdoc, langRange: options });
  } });
  await auth.login('fixture', 'mock-password');
  const service = new SubmissionService(auth);
  const receipts: (Receipt | undefined)[] = [];
  const request = {
    problem, read: async () => 'synthetic', confirm: async () => true,
    remember: async (receipt: Receipt | undefined) => { receipts.push(receipt); },
  };
  return { service, request, auth, receipts, diagnostics, posts: () => calls.filter(c => /^POST .*submit/.test(c)).length };
}

test('confirmation, duplicate clicks and polling send exactly one source snapshot', async () => {
  const ctx = await setup(async (_, init) => {
    assert.deepEqual(JSON.parse(String(init.body)), { lang: CPP20, code: 'synthetic' });
    return Response.json({ rid });
  });
  const { request, service } = ctx;
  assert.equal(await service.submit({ ...request, confirm: async () => false }, signal), undefined);
  assert.equal(ctx.posts(), 0);
  const sending = service.submit(request, signal);
  await assert.rejects(service.submit(request, signal), { kind: 'busy' });
  assert.equal(await sending, rid);
  assert.deepEqual(ctx.receipts, [{ docId: 45 }, { docId: 45, rid }]);
  ctx.auth.close();
  await ctx.auth.restore();
  const result = await service.poll(ctx.auth.require(), 45, rid, signal, () => {});
  assert.equal(result.score, 0);
  assert.equal(ctx.posts(), 1);
  assert.doesNotMatch(ctx.diagnostics.join(' '), /synthetic|mock-|123456/);
});

test('ambiguous result is persisted, never replayed', async () => {
  for (const post of [async () => Response.json({}), async () => new Response('', { status: 503 }),
    async () => { throw Error('connection dropped'); }]) {
    const ctx = await setup(post);
    await assert.rejects(ctx.service.submit(ctx.request, signal), { kind: 'unknown' });
    assert.deepEqual(ctx.receipts, [{ docId: 45 }]);
    assert.equal(ctx.posts(), 1);
  }
});

test('changed file and incompatible language never send a POST', async () => {
  const ctx = await setup(async () => Response.json({ rid }));
  let n = 0;
  await assert.rejects(ctx.service.submit({ ...ctx.request, read: async () => String(n++) }, signal), { kind: 'changed' });
  assert.equal(ctx.posts(), 0);
  const denied = await setup(async () => Response.json({ rid }), { py: 'Python' });
  await assert.rejects(denied.service.submit(denied.request, signal), { kind: 'language' });
  assert.equal(denied.posts(), 0);
});

test('deadlines and explicit cancellation interrupt network requests', async () => {
  const client = new HydroClient({ timeout: () => 15, transport: async (_, init) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(account)), 500);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Error('stopped')); });
    }),
  });
  await assert.rejects(client.verify(), { kind: 'timeout' });
  await assert.rejects(client.verify(AbortSignal.abort()), { kind: 'cancelled' });
});

test('record fields, permission checks, status and partial scores', () => {
  assert.equal(parseRecord({ ...row, score: 30 }, 7).score, 30);
  for (const status of [0, 20, 21, 22, 8, 9, 999]) {
    assert.equal(parseRecord({ ...row, status }, 7).score, undefined);
  }
  assert.equal(parseRecord({ ...row, status: 999 }, 7).state, 'unknown');
  assert.throws(() => parseHistory({ page: 1, rdocs: [row] }, 8, 1));
  assert.throws(() => parseHistory({ page: 2, rdocs: [row] }, 7, 1));
  assert.throws(() => parseRecord({ ...row, contest: rid }, 7));
});

test('authentication redirect is verified with GET and a failed logout still erases local credentials', async () => {
  const secrets = new Secrets();
  const methods: string[] = [];
  const auth = new AuthService(secrets, { transport: async (url, init) => {
    methods.push(init.method!);
    if (url.includes('/logout')) return new Response('', { status: 503 });
    if (init.method === 'POST') return new Response('', { status: 302, headers: { Location: '/', 'Set-Cookie': cookie } });
    if (url.includes('/login')) return Response.json({ builtInLogin: true });
    return Response.json(account);
  } });
  await auth.login('fixture', 'pw');
  assert.deepEqual(methods, ['GET', 'POST', 'GET']);
  await assert.rejects(auth.logout(), { kind: 'offline' });
  assert.equal(secrets.value, undefined);
  assert.equal(auth.current, undefined);
});

test('an abort after dispatch is uncertain and never retries', async () => {
  const cancel = new AbortController();
  const ctx = await setup(async () => {
    cancel.abort();
    throw Error('cancelled after dispatch');
  });
  await assert.rejects(ctx.service.submit(ctx.request, cancel.signal), { kind: 'unknown' });
  assert.equal(ctx.posts(), 1);
  assert.deepEqual(ctx.receipts, [{ docId: 45 }]);
});

test('cancel during confirmation leaves no receipt and sends nothing', async () => {
  const cancel = new AbortController();
  const ctx = await setup(async () => Response.json({ rid }));
  await assert.rejects(ctx.service.submit({
    ...ctx.request, confirm: async () => { cancel.abort(); return true; },
  }, cancel.signal), { kind: 'cancelled' });
  assert.equal(ctx.posts(), 0);
  assert.deepEqual(ctx.receipts, []);
});

test('a different account at confirmation prevents submission', async () => {
  let uid = 7;
  const auth = new AuthService(new Secrets(), { transport: async (url, init) => {
    if (url.includes('/login')) return Response.json({ builtInLogin: true });
    if (url.includes('/home/')) return Response.json({ current: { _id: uid, uname: 'mock' } });
    assert.equal(init.method, 'GET');
    return Response.json({ pdoc, langRange: [CPP20] });
  } });
  await auth.login('mock', 'pw');
  await assert.rejects(new SubmissionService(auth).submit({
    problem, read: async () => 'example', confirm: async () => { uid = 8; return true; },
    remember: async () => { assert.fail('no receipt'); },
  }, signal), { kind: 'auth' });
});

test('polling an in-progress record can be cancelled or resumed without a POST', async () => {
  let count = 0;
  const auth = new AuthService(new Secrets(), { transport: async (url, init) => {
    if (url.includes('/login')) return Response.json({ builtInLogin: true });
    if (url.includes('/home/')) return Response.json(account);
    assert.equal(init.method, 'GET');
    return Response.json({ rdoc: { ...row, status: ++count > 2 ? 2 : 20 } });
  } });
  await auth.login('fixture', 'pw');
  const service = new SubmissionService(auth);
  const cancel = new AbortController();
  const session = auth.require();
  await assert.rejects(service.poll(session, 45, rid, cancel.signal, () => cancel.abort()), { kind: 'cancelled' });
  await assert.rejects(service.poll(session, 45, rid, signal, () => {}, 15), { kind: 'timeout' });
  assert.equal((await service.poll(session, 45, rid, signal, () => {})).score, 0);
  assert.equal(count, 3);
  await assert.rejects(session.client.record(7, rid, 46), { kind: 'forbidden' });
});
