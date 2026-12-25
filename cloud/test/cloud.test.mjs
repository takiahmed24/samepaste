import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createTestHarness } from 'wrangler';

const SIGN_KEY = 'test-only-'.repeat(5);
const token = (role, id, key = SIGN_KEY) => `${role}.${id}.${crypto.createHmac('sha256', key).update(`${role}.${id}`).digest('base64url')}`;
const PC = token('pc', crypto.randomUUID());
const MB = 1024 * 1024;
let mf, base;

before(async () => {
  mf = createTestHarness({
    root: fileURLToPath(new URL('..', import.meta.url)),
    workers: [{ configPath: './wrangler.jsonc', vars: { MAX_TOTAL: 8 * MB }, secrets: { SIGN_KEY } }],
  });
  base = (await mf.listen()).url.origin;
});
after(() => mf.close());

async function api(method, path, { as = PC, body, headers = {} } = {}) {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${base}/api/${path}`, {
    method, body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    headers: { 'x-client': 'app', ...(as && { authorization: `Bearer ${as}` }), ...(body && !raw && { 'content-type': 'application/json' }), ...headers },
  });
  return { status: res.status, headers: res.headers, body: res.headers.get('content-type')?.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
}
const meta = () => crypto.randomBytes(60).toString('base64');
async function invite() {
  const pid = crypto.randomBytes(16).toString('base64url');
  const box = crypto.randomBytes(60).toString('base64');
  assert.equal((await api('POST', 'invites', { body: { pid, box } })).status, 200);
  return { pid, box };
}
async function join(platform = 'android') {
  const { pid } = await invite();
  return (await api('POST', 'claim', { as: null, body: { pid, name: 'Phone', platform } })).body;
}
const cursor = async () => {
  let seq = 0;
  for (;;) { const { body } = await api('GET', `sync?since=${seq}`); seq = body.seq; if (!body.more) return seq; }
};

test('no token, a forged token and other sites are refused', async () => {
  assert.equal((await api('GET', 'sync', { as: null })).status, 401);
  assert.equal((await api('GET', 'sync', { as: token('pc', crypto.randomUUID(), 'x'.repeat(40)) })).status, 401);
  assert.equal((await api('GET', 'sync', { as: token('dev', crypto.randomUUID()) })).status, 401);
  assert.equal((await api('GET', 'sync', { as: null, headers: { 'x-role': 'pc', 'x-device': 'a' } })).status, 401);
  assert.equal((await api('GET', 'sync', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await api('DELETE', `items/${crypto.randomUUID()}`, { headers: { 'x-client': '' } })).status, 403);
});

test('the page is served with its strict headers', async () => {
  for (const [path, type] of [['/', 'text/html'], ['/app.js', 'javascript'], ['/sw.js', 'javascript']]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').includes(type));
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.equal((await fetch(`${base}/_headers`)).status, 404);
});

test('a code works once, only the newest one, and only the PC makes them', async () => {
  const first = await invite();
  const { pid, box } = await invite();
  const claim = (id) => api('POST', 'claim', { as: null, body: { pid: id, name: 'A', platform: 'android' } });
  assert.equal((await claim(first.pid)).status, 410);
  const ok = await claim(pid);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.box, box);
  assert.equal((await claim(pid)).status, 410);
  assert.equal((await claim('short')).status, 400);
  assert.equal((await api('GET', 'me', { as: ok.body.token })).body.name, 'A');
  assert.equal((await api('POST', 'invites', { as: ok.body.token, body: { pid, box } })).status, 403);
});

test('the web page gets a cookie and never sees the token', async () => {
  const { pid } = await invite();
  const res = await api('POST', 'claim', { as: null, headers: { 'x-client': 'web' }, body: { pid, name: 'i', platform: 'iphone' } });
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^__Host-sp=dev\..*HttpOnly; Secure; SameSite=Strict; Path=\//);
  assert.equal(res.body.token, undefined);
  assert.equal((await api('GET', 'me', { as: null, headers: { cookie: cookie.split(';')[0] } })).body.platform, 'iphone');
});

test('a removed device is locked out and cannot remove others', async () => {
  const a = await join();
  const b = await join();
  assert.equal((await api('DELETE', `devices/${b.id}`, { as: a.token })).status, 403);
  assert.equal((await api('DELETE', `devices/${a.id}`)).status, 200);
  assert.equal((await api('GET', 'sync', { as: a.token })).status, 401);
  assert.equal((await api('DELETE', `devices/${b.id}`, { as: b.token })).status, 200);
});

test('the same item sent twice, at the same time, is stored once', async () => {
  const phone = await join();
  const since = await cursor();
  const id = crypto.randomUUID();
  const sent = await Promise.all([PC, phone.token, PC].map((as) => api('PUT', `items/${id}`, { as, body: { meta: meta(), parts: 0 } })));
  assert.deepEqual(sent.map((r) => r.status).sort(), [200, 200, 201]);
  const { items } = (await api('GET', `sync?since=${since}`)).body;
  assert.equal(items.filter((i) => i.id === id).length, 1);
});

test('a delete wins, also when it comes before the item', async () => {
  const id = crypto.randomUUID();
  await api('DELETE', `items/${id}`);
  assert.equal((await api('PUT', `items/${id}`, { body: { meta: meta(), parts: 0 } })).body.state, 'deleted');
  const two = crypto.randomUUID();
  await api('PUT', `items/${two}`, { body: { meta: meta(), parts: 0 } });
  const since = await cursor();
  await api('DELETE', `items/${two}`);
  await api('DELETE', `items/${two}`);
  assert.deepEqual((await api('GET', `sync?since=${since}`)).body.items.map((i) => [i.id, i.deleted, i.meta]), [[two, true, undefined]]);
});

test('a file needs all parts, comes back the same, and hides until it is complete', async () => {
  const id = crypto.randomUUID();
  const parts = [crypto.randomBytes(MB + 28), crypto.randomBytes(500)];
  assert.equal((await api('PUT', `parts/${id}/1`, { body: parts[1] })).status, 201);
  assert.equal((await api('PUT', `items/${id}`, { body: { meta: meta(), parts: 2 } })).status, 409);
  assert.equal((await api('GET', `parts/${id}/1`)).status, 404);
  assert.deepEqual((await api('GET', `parts/${id}`)).body.have, [1]);
  await api('PUT', `parts/${id}/0`, { body: parts[0] });
  assert.equal((await api('PUT', `items/${id}`, { body: { meta: meta(), parts: 2 } })).status, 201);
  for (const n of [0, 1]) assert.ok(parts[n].equals((await api('GET', `parts/${id}/${n}`)).body));
  assert.equal((await api('PUT', `parts/${crypto.randomUUID()}/0`, { body: crypto.randomBytes(MB + 29) })).status, 413);
  assert.equal((await api('PUT', `parts/${crypto.randomUUID()}/25`, { body: parts[1] })).status, 413);
});

test('when the space is full the oldest file leaves, its item stays', async () => {
  const ids = [];
  const since = await cursor();
  for (let i = 0; i < 9; i++) {
    const id = crypto.randomUUID();
    ids.push(id);
    assert.equal((await api('PUT', `parts/${id}/0`, { body: crypto.randomBytes(MB) })).status, 201);
    assert.equal((await api('PUT', `items/${id}`, { body: { meta: meta(), parts: 1 } })).status, 201);
  }
  const byId = Object.fromEntries((await api('GET', `sync?since=${since}`)).body.items.map((i) => [i.id, i]));
  assert.equal(byId[ids[0]].gone, true);
  assert.ok(byId[ids[0]].meta);
  assert.equal((await api('GET', `parts/${ids[0]}/0`)).status, 404);
  assert.equal(byId[ids[8]].gone, undefined);
  assert.equal((await api('GET', `parts/${ids[8]}/0`)).status, 200);
});

test('bad input is refused', async () => {
  const id = crypto.randomUUID();
  for (const body of [{}, { meta: '<script>'.repeat(9), parts: 0 }, { meta: meta(), parts: -1 }, { meta: meta(), parts: 1.5 }, { meta: meta(), parts: 26 }]) {
    assert.equal((await api('PUT', `items/${id}`, { body })).status, 400);
  }
  assert.equal((await api('PUT', 'items/not-an-id', { body: { meta: meta(), parts: 0 } })).status, 404);
});

test('large texts come in pages, none lost', async () => {
  const since = await cursor();
  const big = 'A'.repeat(900_000);
  for (let i = 0; i < 6; i++) await api('PUT', `items/${crypto.randomUUID()}`, { body: { meta: big, parts: 0 } });
  let seq = since, n = 0, pages = 0, more = true;
  while (more) { const { body } = await api('GET', `sync?since=${seq}`); n += body.items.filter((i) => i.meta === big).length; seq = body.seq; more = body.more; pages++; }
  assert.ok(pages > 1);
  assert.equal(n, 6);
});

test('when only texts are left the oldest text leaves, sending never stops', async () => {
  const since = await cursor();
  const big = 'B'.repeat(2_000_000);
  const ids = [];
  for (let i = 0; i < 6; i++) {
    ids.push(crypto.randomUUID());
    assert.equal((await api('PUT', `items/${ids[i]}`, { body: { meta: big, parts: 0 } })).status, 201);
  }
  const all = {};
  for (let seq = since, more = true; more;) { const { body } = await api('GET', `sync?since=${seq}`); for (const i of body.items) all[i.id] = i; ({ seq, more } = body); }
  assert.deepEqual([all[ids[0]].gone, all[ids[0]].meta], [true, null]);
  assert.equal(all[ids[5]].meta, big);
});

test('a WebSocket tells other devices about a change and closes on removal', async () => {
  const phone = await join();
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/events`, ['samepaste', phone.token]);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const heard = new Promise((ok) => { ws.onmessage = (e) => ok(e.data); });
  await api('PUT', `items/${crypto.randomUUID()}`, { body: { meta: meta(), parts: 0 } });
  assert.equal(await heard, 'changed');
  assert.equal((await api('GET', 'devices')).body.find((d) => d.id === phone.id).online, true);
  const closed = new Promise((ok) => { ws.onclose = (e) => ok(e.code); });
  const told = new Promise((ok) => { ws.onmessage = (e) => e.data === 'removed' && ok(); });
  await api('DELETE', `devices/${phone.id}`);
  await told;
  assert.equal(await closed, 4001);
});

test('trying many codes is stopped', async () => {
  const tries = [];
  for (let i = 0; i < 12; i++) tries.push((await api('POST', 'claim', { as: null, body: { pid: 'A'.repeat(22) } })).status);
  assert.equal(tries.at(-1), 429);
});
