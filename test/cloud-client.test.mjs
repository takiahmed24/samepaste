// The PC side of the cloud against the real Worker, running on this computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto, { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../server/server.mjs';
import { setup, loadConfig, seal, open, metaAad, partAad, codeOf, inviteKeys, PART } from '../server/cloud.mjs';

const cloudRoot = fileURLToPath(new URL('../cloud/', import.meta.url));
const { createTestHarness } = await import(pathToFileURL(createRequire(path.join(cloudRoot, 'package.json')).resolve('wrangler')));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samepaste-cloud-'));
const V = JSON.parse(fs.readFileSync(new URL('vectors.json', import.meta.url)));
const hex = (s) => Buffer.from(s, 'hex');

let config = setup(dir, 'http://127.0.0.1:1');
const mf = createTestHarness({
  root: cloudRoot,
  workers: [{ configPath: './wrangler.jsonc', secrets: { SIGN_KEY: config.signKey } }],
});
const workerPort = Number((await mf.listen()).url.port);

// The PC reaches the Worker through this pipe, so a test can cut the line.
const socks = new Set();
let lineCut = false;
const pipe = net.createServer((a) => {
  if (lineCut) return a.destroy();
  const b = net.connect(workerPort, '127.0.0.1');
  for (const [x, y] of [[a, b], [b, a]]) {
    socks.add(x);
    x.pipe(y);
    x.on('error', () => y.destroy());
    x.on('close', () => { socks.delete(x); y.destroy(); });
  }
});
await new Promise((r) => pipe.listen(0, '127.0.0.1', r));
const cut = () => { lineCut = true; for (const s of socks) s.destroy(); };
const mend = () => { lineCut = false; };
const base = `http://127.0.0.1:${pipe.address().port}`;
const direct = `http://127.0.0.1:${workerPort}`;
config = setup(dir, base);

const boot = () => startServer({ port: 0, udpPort: 0, dataDir: dir, cloudOptions: { retry: 100, log: () => {} } });
let s = await boot();
test.after(async () => {
  await s.close();
  await mf.close();
  pipe.close();
  for (const x of socks) x.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

const uuid = () => crypto.randomUUID();
function pc(method, p, { body, host = 'localhost', headers = {} } = {}) {
  const raw = Buffer.isBuffer(body);
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: s.port, method, path: p, headers: {
      Host: `${host}:${s.port}`, 'X-Client': 'app', ...(body && !raw && { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        let json; try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, buf, json });
      });
    });
    r.on('error', reject);
    r.end(raw ? body : body && JSON.stringify(body));
  });
}
const local = async () => (await pc('GET', '/api/sync?since=0')).json.items;
const localItem = async (id) => (await local()).find((i) => i.id === id);
async function until(check, what) {
  const end = Date.now() + 10_000;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) assert.fail(`Timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

// ---- a phone that only knows the cloud ----
let phone;
async function far(method, p, body, as = phone?.token) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(`${direct}/api/${p}`, { method, body: raw || !body ? body : JSON.stringify(body),
    headers: { 'x-client': 'app', ...(as && { authorization: `Bearer ${as}` }), ...(body && !raw && { 'content-type': 'application/json' }) } });
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
const farList = async () => (await far('GET', 'sync?since=0')).body.items;
const farItem = async (id) => (await farList()).find((i) => i.id === id);
const lock = (id, m, key = config.key) => seal(key, metaAad(id), JSON.stringify({ device: 'Phone', platform: 'android', created: Date.now() - 5000, ...m })).toString('base64');
const readFar = (row) => JSON.parse(open(config.key, metaAad(row.id), Buffer.from(row.meta, 'base64')));
async function farText(text, id = uuid(), key) {
  assert.equal((await far('PUT', `items/${id}`, { meta: lock(id, { kind: 'text', text }, key), parts: 0 })).status, 201);
  return id;
}
async function farFile(data, { id = uuid(), damage = false } = {}) {
  const parts = Math.ceil(data.length / PART);
  for (let n = 0; n < parts; n++) {
    const sealed = seal(config.key, partAad(id, n, parts), data.subarray(n * PART, (n + 1) * PART));
    if (damage) sealed[20] ^= 1;
    await far('PUT', `parts/${id}/${n}`, sealed);
  }
  assert.equal((await far('PUT', `items/${id}`, { meta: lock(id, { kind: 'file', name: 'a/b.png', mime: 'image/png', size: data.length }), parts })).status, 201);
  return id;
}
async function claim(name = 'Phone') {
  const { json } = await pc('POST', '/api/cloud-code');
  assert.equal(json.on, true);
  assert.match(json.qr, /^data:image\/png/);
  const code = json.code.replaceAll(' ', '');
  assert.equal(json.link, `${base}/#${code}`);
  let bits = '';
  for (const c of code) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0');
  const secret = Buffer.from(bits.slice(0, 128).match(/.{8}/g).map((b) => Number.parseInt(b, 2)));
  const { pid, boxKey } = inviteKeys(secret);
  const { status, body } = await far('POST', 'claim', { pid, name, platform: 'android' }, null);
  assert.equal(status, 200);
  assert.deepEqual(open(boxKey, `sp1|box|${pid}`, Buffer.from(body.box, 'base64')), config.key);
  return body;
}

test('the fixed examples match, also with the browser\'s own locking code', async () => {
  const { subtle } = webcrypto;
  const key = hex(V.spaceKey);
  assert.equal(seal(key, V.meta.aad, V.meta.json, hex(V.nonce)).toString('base64'), V.meta.sealed);
  assert.equal(open(key, V.part.aad, hex(V.part.sealed)).toString('hex'), V.part.plain);
  assert.equal(codeOf(hex(V.invite.secret)), V.invite.code);
  const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const web = await subtle.encrypt({ name: 'AES-GCM', iv: hex(V.nonce), additionalData: Buffer.from(V.meta.aad) }, k, Buffer.from(V.meta.json));
  assert.equal(Buffer.concat([hex(V.nonce), Buffer.from(web)]).toString('base64'), V.meta.sealed);
  const s0 = await subtle.importKey('raw', hex(V.invite.secret), 'HKDF', false, ['deriveBits']);
  const bits = (info, n) => subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: Buffer.from(info) }, s0, n);
  assert.equal(Buffer.from(await bits('sp1 pid', 128)).toString('base64url'), V.invite.pid);
  assert.equal(Buffer.from(await bits('sp1 box', 256)).toString('hex'), V.invite.boxKey);
});

test('setup run again keeps the keys', () => {
  const before = loadConfig(dir);
  assert.deepEqual(setup(dir, base), before);
  assert.throws(() => setup(fs.mkdtempSync(path.join(dir, 'x-')), 'http://example.com'), /https/);
});

test('a phone joins with the code and gets what the PC has', async () => {
  const id = uuid();
  await pc('POST', '/api/items', { body: { id, text: 'from the PC' } });
  phone = await claim();
  const row = await until(() => farItem(id), 'PC text in the cloud');
  assert.equal(readFar(row).text, 'from the PC');
  assert.equal(readFar(row).device, 'PC');
  assert.ok(!JSON.stringify(row).includes('from the PC'));
});

test('text and files arrive both ways', async () => {
  const id = await farText('from the phone');
  const it = await until(() => localItem(id), 'phone text on the PC');
  assert.deepEqual([it.text, it.device, it.platform], ['from the phone', 'Phone', 'android']);
  assert.ok(Date.now() - it.created >= 5000);

  const data = crypto.randomBytes(2 * PART + 77);
  const fid = await farFile(data);
  const f = await until(() => localItem(fid), 'phone file on the PC');
  assert.deepEqual([f.name, f.size, f.mime], ['a_b.png', data.length, 'image/png']);
  assert.deepEqual((await pc('GET', `/api/files/${fid}`)).buf, data);

  for (const bytes of [data, Buffer.alloc(0)]) {
    const up = uuid();
    assert.equal((await pc('PUT', `/api/files/${up}`, { body: bytes, headers: { 'X-Name': 'p.bin', 'Content-Length': bytes.length } })).status, 201);
    const row = await until(() => farItem(up), 'PC file in the cloud');
    assert.equal(row.parts, Math.ceil(bytes.length / PART));
    const got = [];
    for (let n = 0; n < row.parts; n++) got.push(open(config.key, partAad(up, n, row.parts), (await far('GET', `parts/${up}/${n}`)).body));
    assert.deepEqual(Buffer.concat(got), bytes);
  }
});

test('the same item over both paths is there once', async () => {
  const id = uuid();
  await Promise.all([farText('twice', id), pc('POST', '/api/items', { body: { id, text: 'twice' } })]);
  const marker = await farText('after twice');
  await until(() => localItem(marker), 'marker');
  assert.equal((await local()).filter((i) => i.id === id).length, 1);
  assert.equal((await farList()).filter((i) => i.id === id).length, 1);

  const data = crypto.randomBytes(PART + 5);
  const fid = uuid();
  await Promise.all([farFile(data, { id: fid }), pc('PUT', `/api/files/${fid}`, { body: data, headers: { 'X-Name': 'f' } })]);
  await until(() => localItem(fid), 'file');
  await until(() => farItem(fid), 'file in the cloud');
  assert.deepEqual((await pc('GET', `/api/files/${fid}`)).buf, data);
  assert.equal((await local()).filter((i) => i.id === fid).length, 1);
});

test('a delete goes both ways, also when it comes before the item', async () => {
  const a = await farText('delete on the PC');
  const b = await farText('delete on the phone');
  await until(() => localItem(b), 'both');
  await pc('DELETE', `/api/items/${a}`);
  await until(async () => (await farItem(a)).deleted, 'deleted in the cloud');
  await far('DELETE', `items/${b}`);
  await until(async () => (await localItem(b)).deleted, 'deleted on the PC');
  const c = uuid();
  await far('DELETE', `items/${c}`);
  await until(() => localItem(c), 'early delete');
  assert.equal((await pc('POST', '/api/items', { body: { id: c, text: 'too late' } })).json.deleted, true);
});

test('wrongly locked and changed items are skipped, the next one arrives', async () => {
  const wrong = await farText('other key', uuid(), crypto.randomBytes(32));
  const changed = await farFile(crypto.randomBytes(500), { damage: true });
  const moved = uuid(); // a real item put back under another id
  await far('PUT', `items/${moved}`, { meta: lock(uuid(), { kind: 'text', text: 'moved' }), parts: 0 });
  const good = await farText('good one');
  await until(() => localItem(good), 'the good one');
  for (const id of [wrong, changed, moved]) assert.equal(await localItem(id), undefined);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'files')).filter((f) => f.endsWith('.part')), []);
});

test('a file over 25 MB stays on the Wi-Fi and does not hold up the rest', async () => {
  const big = uuid(), next = uuid();
  assert.equal((await pc('PUT', `/api/files/${big}`, { body: Buffer.alloc(25 * PART + 1), headers: { 'X-Name': 'big' } })).status, 201);
  await pc('POST', '/api/items', { body: { id: next, text: 'after big' } });
  await until(() => farItem(next), 'next item');
  assert.equal(await farItem(big), undefined);
  assert.deepEqual((await far('GET', `parts/${big}`)).body.have, []);
});

test('without the cloud the PC works on, and both sides catch up after', async () => {
  cut();
  const mine = uuid();
  assert.equal((await pc('POST', '/api/items', { body: { id: mine, text: 'cloud is away' } })).status, 201);
  const theirs = await farText('PC cannot hear this yet');
  assert.equal((await pc('POST', '/api/cloud-code')).status, 503);
  assert.equal((await pc('POST', '/api/pair-code')).status, 200);
  assert.equal((await pc('GET', '/api/devices')).status, 200);
  assert.equal(await localItem(theirs), undefined);
  mend();
  await until(() => localItem(theirs), 'missed item');
  await until(() => farItem(mine), 'waiting item');
  const live = await farText('live again'); // through the new socket
  await until(() => localItem(live), 'live item');
});

test('the PC catches up on start and sends nothing twice', async () => {
  await s.close();
  const id = await farText('PC was off');
  const gone = await farText('sent and deleted while off');
  await far('DELETE', `items/${gone}`);
  const seq = (await far('GET', 'sync?since=0')).body.seq;
  s = await boot();
  await until(() => localItem(id), 'missed item');
  assert.equal((await until(() => localItem(gone), 'delete')).deleted, true);
  const marker = uuid();
  await pc('POST', '/api/items', { body: { id: marker, text: 'marker' } });
  assert.equal((await until(() => farItem(marker), 'marker')).seq, seq + 1);
});

test('one line for a phone on both paths, and removing it closes both', async () => {
  const { json: code } = await pc('POST', '/api/pair-code');
  const wifi = (await pc('POST', '/api/pair', { host: '127.0.0.2', body: { code: code.code, name: 'Both', platform: 'android' } })).json;
  const both = await claim('Both');
  const auth = { Authorization: `Bearer ${wifi.token}` };
  const mine = async () => (await pc('GET', '/api/devices')).json.filter((d) => d.name === 'Both');
  assert.equal((await mine()).length, 2);
  assert.equal((await pc('POST', '/api/cloud-id', { host: '127.0.0.2', headers: auth, body: { id: both.id } })).status, 200);
  assert.deepEqual((await mine()).map((d) => [d.id, d.wifi, d.cloud]), [[wifi.id, true, true]]);
  cut(); // the removal must not get lost when the cloud is away
  await pc('DELETE', `/api/devices/${wifi.id}`);
  assert.equal((await mine()).length, 0);
  assert.equal((await pc('GET', '/api/sync', { host: '127.0.0.2', headers: auth })).status, 401);
  mend();
  await until(async () => (await far('GET', 'me', null, both.token)).status === 401, 'removed in the cloud');
  // a phone that is only in the cloud
  assert.ok((await pc('GET', '/api/devices')).json.some((d) => d.id === phone.id && !d.wifi));
  await pc('DELETE', `/api/devices/${phone.id}`);
  await until(async () => (await far('GET', 'me')).status === 401, 'phone removed');
});
