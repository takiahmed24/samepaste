import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server/server.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samepaste-'));
const s = await startServer({ port: 0, udpPort: 0, dataDir: dir });
const local = `localhost:${s.port}`;
// A numeric host other than 127.0.0.1 counts as remote, so this acts like a phone.
const phone = `127.0.0.2:${s.port}`;
test.after(async () => { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function call(host, method, p, { body, headers = {}, raw } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, method, path: p, headers: {
      Host: host, 'X-Client': 'app', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json; try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    r.on('error', reject);
    r.end(raw ?? (body ? JSON.stringify(body) : undefined));
  });
}
const newCode = async () => (await call(local, 'POST', '/api/pair-code')).json.code;
const addPhone = async (name) => (await call(phone, 'POST', '/api/pair', { body: { code: await newCode(), name, platform: 'android' } })).json;
const auth = (d) => ({ Authorization: `Bearer ${d.token}` });

test('unpaired devices get nothing', async () => {
  for (const [m, p] of [['GET', '/api/sync'], ['GET', '/api/events'], ['GET', '/api/devices'], ['POST', '/api/pair-code'],
    ['GET', `/api/files/${crypto.randomUUID()}`], ['DELETE', `/api/items/${crypto.randomUUID()}`], ['PUT', `/api/files/${crypto.randomUUID()}`]]) {
    assert.equal((await call(phone, m, p)).status, 401, `${m} ${p}`);
  }
});

test('pairing: one code, one device, five tries', async () => {
  const code = await newCode();
  const ok = await call(phone, 'POST', '/api/pair', { body: { code, name: 'A' } });
  assert.equal(ok.status, 200);
  assert.equal((await call(phone, 'POST', '/api/pair', { body: { code, name: 'B' } })).status, 410);
  const code2 = await newCode();
  const wrong = code2 === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await call(phone, 'POST', '/api/pair', { body: { code: wrong } })).status, 403);
  assert.equal((await call(phone, 'POST', '/api/pair', { body: { code: code2 } })).status, 410);
});

test('web pairing hides the token in an HttpOnly cookie', async () => {
  const r = await call(phone, 'POST', '/api/pair', { body: { code: await newCode(), name: 'iPhone', platform: 'iphone' }, headers: { 'X-Client': 'web' } });
  assert.equal(r.json.token, undefined);
  assert.match(r.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/);
  const me = await call(phone, 'GET', '/api/me', { headers: { Cookie: r.headers['set-cookie'][0].split(';')[0] } });
  assert.equal(me.json.platform, 'iphone');
});

test('text goes to every device, once, and deletes sync', async () => {
  const [a, b] = [await addPhone('A'), await addPhone('B')];
  const id = crypto.randomUUID();
  const text = 'hello \u0986\u09ae\u09bf <b>\n';
  const body = { id, text, created: Date.now() - 5000, device: 'fake', seq: 999, platform: 'pc' };
  assert.equal((await call(phone, 'POST', '/api/items', { body, headers: auth(a) })).status, 201);
  assert.equal((await call(phone, 'POST', '/api/items', { body, headers: auth(a) })).status, 200);
  const got = (await call(phone, 'GET', '/api/sync?since=0', { headers: auth(b) })).json;
  const mine = got.items.filter((i) => i.id === id);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].text, text);
  assert.equal(mine[0].device, 'A'); // sender cannot fake these
  assert.equal(mine[0].platform, 'android');
  await call(phone, 'DELETE', `/api/items/${id}`, { headers: auth(b) });
  const after = (await call(phone, 'GET', `/api/sync?since=${got.seq}`, { headers: auth(a) })).json;
  assert.deepEqual(after.items.map((i) => [i.id, i.deleted]), [[id, true]]);
  // A late retry must not bring it back.
  assert.equal((await call(phone, 'POST', '/api/items', { body, headers: auth(a) })).json.deleted, true);
});

test('files arrive byte for byte and html never runs', async () => {
  const a = await addPhone('A');
  const raw = crypto.randomBytes(3_000_000);
  const id = crypto.randomUUID();
  const up = await call(phone, 'PUT', `/api/files/${id}`, { raw, headers: { ...auth(a), 'X-Name': encodeURIComponent('../../evil "\u09ab.html'), 'Content-Type': 'text/html' } });
  assert.equal(up.status, 201);
  assert.ok(!/[\\/"]/.test(up.json.name));
  const down = await call(phone, 'GET', `/api/files/${id}`, { headers: auth(a) });
  assert.ok(down.buf.equals(raw));
  assert.equal(down.headers['content-type'], 'application/octet-stream');
  assert.match(down.headers['content-disposition'], /^attachment/);
  assert.equal(down.headers['x-content-type-options'], 'nosniff');
  await call(phone, 'DELETE', `/api/items/${id}`, { headers: auth(a) });
  assert.equal((await call(phone, 'GET', `/api/files/${id}`, { headers: auth(a) })).status, 404);
  assert.equal(fs.existsSync(path.join(dir, 'files', id)), false);
});

test('a broken upload leaves nothing and can be retried', async () => {
  const a = await addPhone('A');
  const id = crypto.randomUUID();
  await new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', path: `/api/files/${id}`, headers: { Host: phone, 'X-Client': 'app', 'Content-Length': 1000, ...auth(a) } });
    r.on('error', resolve);
    r.write('half');
    setTimeout(() => r.destroy(), 100);
    r.on('close', resolve);
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'files')).filter((f) => f.startsWith(id)), []);
  assert.equal((await call(phone, 'PUT', `/api/files/${id}`, { raw: 'whole', headers: auth(a) })).status, 201);
});

test('changes are pushed at once, and removing a device cuts it off', async () => {
  const a = await addPhone('A');
  let data = '';
  let ended = false;
  await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { Host: phone, ...auth(a) } }, (res) => {
      res.on('data', (c) => { data += c; resolve(); });
      res.on('end', () => { ended = true; });
    });
  });
  await call(local, 'POST', '/api/items', { body: { id: crypto.randomUUID(), text: 'x' } });
  await new Promise((r) => setTimeout(r, 100));
  assert.match(data, /changed/);
  assert.equal((await call(phone, 'DELETE', `/api/devices/${a.id}`, { headers: auth(a) })).status, 403);
  await call(local, 'DELETE', `/api/devices/${a.id}`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ended, true);
  assert.equal((await call(phone, 'GET', '/api/sync', { headers: auth(a) })).status, 401);
});

test('other websites and strange hosts are blocked', async () => {
  const body = { id: crypto.randomUUID(), text: 'x' };
  assert.equal((await call(local, 'POST', '/api/items', { body, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call(local, 'GET', '/api/sync', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await call(`evil.example:${s.port}`, 'GET', '/api/sync')).status, 403);
  assert.equal((await call(local, 'POST', '/api/items', { body, headers: { 'X-Client': '' } })).status, 403);
  for (const p of ['/.git/config', '/../server/server.mjs', '/data/samepaste.db', '/api/files/..%2f..%2fsamepaste.db']) {
    assert.equal((await call(local, 'GET', p)).status, 404, p);
  }
});

test('search reply is proved to the paired phone', async () => {
  const a = await addPhone('A');
  const nonce = crypto.randomBytes(16).toString('hex');
  const c = dgram.createSocket('udp4');
  const reply = await new Promise((resolve) => {
    c.on('message', (m) => resolve(JSON.parse(m)));
    c.send(JSON.stringify({ app: 'samepaste', nonce, device: a.id }), s.udp.address().port, '127.0.0.1');
  });
  c.close();
  const key = crypto.createHash('sha256').update(a.token).digest('hex');
  assert.equal(reply.proof, crypto.createHmac('sha256', key).update(`${nonce}|${reply.port}|${reply.ips.join(',')}`).digest('hex'));
});
