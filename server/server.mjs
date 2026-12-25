// Samepaste PC server: stores items, pairs devices, pushes changes to them.
import http from 'node:http';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { loadConfig, startCloud } from './cloud.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const MAX_TEXT = 1024 * 1024;
const MAX_JSON = 7 * 1024 * 1024; // JSON escaping can make text up to six times larger
const MAX_FILE = 2 * 1024 ** 3;
const CODE_LIFE = 5 * 60_000;
const CODE_TRIES = 5;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'image/heif']);
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.png': ['icon.png', 'image/png'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'],
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const cleanName = (name) => String(name ?? '').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim().slice(-150) || 'file';
const cleanMime = (value) => {
  const type = String(value ?? '').split(';')[0].toLowerCase();
  return /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
};

/** LAN addresses, the one used for internet traffic first. */
async function lanAddresses() {
  const all = Object.values(os.networkInterfaces()).flat()
    .filter((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))
    .map((a) => a.address);
  const main = await new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const done = (v) => { try { s.close(); } catch {} resolve(v); };
    s.on('error', () => done(null));
    s.connect(53, '8.8.8.8', () => done(s.address().address)); // picks a route, sends nothing
  });
  return all.includes(main) ? [main, ...all.filter((a) => a !== main)] : all;
}

export async function startServer({ port = 4747, udpPort = 4748, dataDir = path.join(ROOT, 'data'), cloudOptions = {} } = {}) {
  const filesDir = path.join(dataDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  for (const f of fs.readdirSync(filesDir)) if (f.endsWith('.part')) fs.rmSync(path.join(filesDir, f));

  const db = new DatabaseSync(path.join(dataDir, 'samepaste.db'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT, name TEXT, mime TEXT,
      size INTEGER, device TEXT NOT NULL, platform TEXT NOT NULL, created INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS items_seq ON items(seq);
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      created INTEGER NOT NULL, seen INTEGER NOT NULL);`);
  if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'cloud_id')) {
    db.exec('ALTER TABLE devices ADD COLUMN cloud_id TEXT'); // the same device in the cloud
  }
  const q = {
    maxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM items'),
    item: db.prepare('SELECT * FROM items WHERE id = ?'),
    since: db.prepare('SELECT * FROM items WHERE seq > ? ORDER BY seq LIMIT 500'),
    add: db.prepare('INSERT INTO items (id, seq, kind, text, name, mime, size, device, platform, created) VALUES (?,?,?,?,?,?,?,?,?,?)'),
    remove: db.prepare('UPDATE items SET deleted = 1, text = NULL, name = NULL, seq = ? WHERE id = ?'),
    addRemoved: db.prepare("INSERT INTO items (id, seq, kind, device, platform, created, deleted) VALUES (?,?,'text','','other',?,1)"),
    byToken: db.prepare('SELECT * FROM devices WHERE token_hash = ?'),
    byId: db.prepare('SELECT * FROM devices WHERE id = ?'),
    devices: db.prepare('SELECT id, name, platform, created, seen, cloud_id FROM devices ORDER BY created'),
    addDevice: db.prepare('INSERT INTO devices (id, name, platform, token_hash, created, seen) VALUES (?,?,?,?,?,?)'),
    dropDevice: db.prepare('DELETE FROM devices WHERE id = ?'),
    linkCloud: db.prepare('UPDATE devices SET cloud_id = ? WHERE id = ?'),
    seen: db.prepare('UPDATE devices SET seen = ? WHERE id = ?'),
  };

  const streams = new Set(); // open event streams: { res, deviceId }
  const uploading = new Set();
  let pairing = null; // { code, expires, tries }

  const nextSeq = () => q.maxSeq.get().n + 1;
  const announce = () => { for (const s of streams) s.res.write('data: changed\n\n'); };
  const publicItem = (r) => (r.deleted
    ? { id: r.id, seq: r.seq, deleted: true }
    : { id: r.id, seq: r.seq, kind: r.kind, text: r.text, name: r.name, mime: r.mime, size: r.size,
        device: r.device, platform: r.platform, created: r.created });

  function addItem(who, { id, kind, text = null, name = null, mime = null, size = null, created }) {
    const now = Date.now();
    const when = Number.isSafeInteger(created) && created > 0 ? Math.min(created, now) : now;
    q.add.run(id, nextSeq(), kind, text, name, mime, size, who.name, who.platform, when);
    announce();
    return publicItem(q.item.get(id));
  }

  /** An unknown id is remembered as deleted, so a delete that comes before its item wins. */
  function removeItem(id) {
    const it = q.item.get(id);
    if (it?.deleted) return;
    if (it) q.remove.run(nextSeq(), id); else q.addRemoved.run(id, nextSeq(), Date.now());
    fs.rmSync(path.join(filesDir, id), { force: true });
    announce();
  }

  let cloud = null;

  /** Wi-Fi and cloud devices in one list; a phone that uses both is one line. */
  async function deviceList() {
    const online = new Set([...streams].map((s) => s.deviceId));
    const far = new Map((await cloud?.devices() ?? []).map((d) => [d.id, d]));
    const list = q.devices.all().map(({ cloud_id: cloudId, ...d }) => {
      const c = far.get(cloudId);
      far.delete(cloudId);
      return { ...d, seen: Math.max(d.seen, c?.seen ?? 0), online: online.has(d.id) || !!c?.online, wifi: true, cloud: !!c };
    });
    return [...list, ...[...far.values()].map((d) => ({ ...d, online: !!d.online, wifi: false, cloud: true }))];
  }

  function checkHost(req) {
    let host;
    try { host = new URL(`http://${req.headers.host}`).hostname; } catch { throw new HttpError(400, 'Bad host'); }
    const own = os.hostname().toLowerCase();
    const ok = net.isIP(host.replace(/^\[|\]$/g, '')) || ['localhost', own, `${own}.local`].includes(host);
    if (!ok) throw new HttpError(403, 'Unknown host');
    return host;
  }

  /** The PC's own browser is trusted; every other device needs its pairing token. */
  function identify(req, host) {
    const ip = req.socket.remoteAddress.replace('::ffff:', '');
    if (['127.0.0.1', '::1'].includes(ip) && ['localhost', '127.0.0.1'].includes(host)) {
      return { id: 'pc', name: 'PC', platform: 'pc', local: true };
    }
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const cookie = /(?:^|;\s*)sp=([^;\s]+)/.exec(req.headers.cookie ?? '')?.[1];
    const token = bearer ?? cookie;
    const device = token && q.byToken.get(sha(token));
    if (!device) return null;
    if (Date.now() - device.seen > 60_000) q.seen.run(Date.now(), device.id);
    return device;
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  async function readJson(req, allowed) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON only');
    const parts = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_JSON) throw new HttpError(413, 'Too large');
      parts.push(c);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new HttpError(400, 'Bad JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Bad JSON');
    return Object.fromEntries(allowed.map((k) => [k, body[k]]));
  }

  async function pair(req, res) {
    const { code, name, platform } = await readJson(req, ['code', 'name', 'platform']);
    if (!pairing || pairing.expires < Date.now()) {
      pairing = null;
      throw new HttpError(410, 'No active code. Press "Add a device" on the PC.');
    }
    const given = Buffer.from(sha(String(code)));
    if (!crypto.timingSafeEqual(given, Buffer.from(sha(pairing.code)))) {
      if (++pairing.tries >= CODE_TRIES) pairing = null;
      throw new HttpError(403, 'Wrong code');
    }
    pairing = null; // one code, one device
    const token = crypto.randomBytes(32).toString('base64url');
    const device = {
      id: crypto.randomUUID(),
      platform: ['iphone', 'android'].includes(platform) ? platform : 'other',
      name: String(name ?? '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) || 'Device',
    };
    q.addDevice.run(device.id, device.name, device.platform, sha(token), Date.now(), Date.now());
    announce();
    if (req.headers['x-client'] === 'app') return send(res, 200, { ...device, token });
    return send(res, 200, device, {
      'Set-Cookie': `sp=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000`,
    });
  }

  async function upload(req, res, who, id) {
    const old = q.item.get(id);
    if (old) { req.resume(); return send(res, 200, publicItem(old)); }
    if (Number(req.headers['content-length']) > MAX_FILE) throw new HttpError(413, 'File is over 2 GB');
    if (uploading.has(id)) throw new HttpError(409, 'Already uploading');
    let name;
    try { name = decodeURIComponent(req.headers['x-name'] ?? ''); } catch { throw new HttpError(400, 'Bad name'); }
    name = cleanName(name);
    const mime = cleanMime(req.headers['content-type']);
    const target = path.join(filesDir, id);
    let size = 0;
    const limit = new Transform({
      transform(chunk, _, cb) {
        size += chunk.length;
        cb(size > MAX_FILE ? new HttpError(413, 'File is over 2 GB') : null, chunk);
      },
    });
    uploading.add(id);
    try {
      await pipeline(req, limit, fs.createWriteStream(`${target}.part`));
      const other = q.item.get(id); // came through the cloud, or was deleted, meanwhile
      if (other) {
        fs.rmSync(`${target}.part`, { force: true });
        return send(res, 200, publicItem(other));
      }
      fs.renameSync(`${target}.part`, target);
    } catch (e) {
      fs.rmSync(`${target}.part`, { force: true });
      throw e;
    } finally { uploading.delete(id); }
    send(res, 201, addItem(who, { id, kind: 'file', name, mime, size, created: Number(req.headers['x-created']) }));
    cloud?.kick();
  }

  async function download(res, id, asFile) {
    const it = q.item.get(id);
    const file = path.join(filesDir, id);
    if (!it || it.deleted || it.kind !== 'file' || !fs.existsSync(file)) throw new HttpError(404, 'Not found');
    const inline = !asFile && INLINE.has(it.mime);
    res.writeHead(200, {
      'Content-Type': inline ? it.mime : 'application/octet-stream',
      'Content-Length': fs.statSync(file).size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(it.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
      'Cache-Control': 'private, max-age=86400',
    });
    await pipeline(fs.createReadStream(file), res);
  }

  async function route(req, res) {
    const host = checkHost(req);
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");

    if (m === 'GET' && Object.hasOwn(PAGES, p)) {
      const [file, type] = PAGES[p];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(WEB, file)));
    }
    if (!p.startsWith('/api/')) throw new HttpError(404, 'Not found');

    // Other websites must not be able to use this server through the owner's browser.
    if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) throw new HttpError(403, 'Blocked');
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Blocked');
    if (m !== 'GET' && !req.headers['x-client']) throw new HttpError(403, 'Blocked');

    if (m === 'POST' && p === '/api/pair') return pair(req, res);
    const who = identify(req, host);
    if (m === 'GET' && p === '/api/me') {
      return send(res, 200, who ? { paired: true, id: who.id, name: who.name, platform: who.platform, local: !!who.local } : { paired: false });
    }
    if (!who) throw new HttpError(401, 'Not paired');

    if (m === 'GET' && p === '/api/sync') {
      const since = Math.max(0, Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0);
      const items = q.since.all(since).map(publicItem);
      return send(res, 200, { items, seq: q.maxSeq.get().n, more: items.length === 500 });
    }
    if (m === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('data: hello\n\n');
      const s = { res, deviceId: who.id };
      streams.add(s);
      res.on('close', () => streams.delete(s));
      return;
    }
    if (m === 'POST' && p === '/api/items') {
      const { id, text, created } = await readJson(req, ['id', 'text', 'created']);
      if (!UUID.test(id)) throw new HttpError(400, 'Bad id');
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'Empty text');
      if (Buffer.byteLength(text) > MAX_TEXT) throw new HttpError(413, 'Text is over 1 MB. Send it as a file.');
      const old = q.item.get(id);
      if (old) return send(res, 200, publicItem(old));
      send(res, 201, addItem(who, { id, kind: 'text', text, created }));
      return cloud?.kick();
    }
    const one = /^\/api\/(items|files|devices)\/([0-9a-f-]{36})$/.exec(p);
    if (one && UUID.test(one[2])) {
      const [, what, id] = one;
      if (what === 'files' && m === 'PUT') return upload(req, res, who, id);
      if (what === 'files' && m === 'GET') return download(res, id, url.searchParams.has('dl'));
      if (what === 'items' && m === 'DELETE') {
        if (!q.item.get(id)) throw new HttpError(404, 'Not found');
        removeItem(id);
        cloud?.kick();
        return send(res, 200, { ok: true });
      }
      if (what === 'devices' && m === 'DELETE') {
        if (!who.local) throw new HttpError(403, 'Only on the PC');
        const far = q.byId.get(id)?.cloud_id;
        if (cloud && far) cloud.dropDevice(far);
        else if (cloud && !q.byId.get(id)) cloud.dropDevice(id);
        q.dropDevice.run(id);
        for (const s of streams) if (s.deviceId === id) { streams.delete(s); s.res.end(); }
        announce();
        return send(res, 200, { ok: true });
      }
    }
    if (m === 'GET' && p === '/api/devices') return send(res, 200, await deviceList());
    if (m === 'POST' && p === '/api/cloud-id') { // a phone on both paths says which cloud device it is
      const { id } = await readJson(req, ['id']);
      if (who.local || !UUID.test(id)) throw new HttpError(400, 'Bad id');
      q.linkCloud.run(id, who.id);
      return send(res, 200, { ok: true });
    }
    if (m === 'POST' && p === '/api/cloud-code') {
      if (!who.local) throw new HttpError(403, 'Only on the PC');
      if (!cloud) return send(res, 200, { on: false });
      try {
        const { code, link, expires } = await cloud.invite();
        return send(res, 200, { on: true, code, expires, link, qr: await QRCode.toDataURL(link, { margin: 2, width: 360 }) });
      } catch { throw new HttpError(503, 'The cloud cannot be reached now. Check the internet and try again.'); }
    }
    if (m === 'POST' && p === '/api/pair-code') {
      if (!who.local) throw new HttpError(403, 'Only on the PC');
      pairing = { code: String(crypto.randomInt(1_000_000)).padStart(6, '0'), expires: Date.now() + CODE_LIFE, tries: 0 };
      const [ip] = await lanAddresses();
      const address = `http://${ip ?? 'localhost'}:${server.address().port}`;
      const qr = await QRCode.toDataURL(address, { margin: 2, width: 360 });
      return send(res, 200, { code: pairing.code, expires: pairing.expires, address, qr });
    }
    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500 && !req.destroyed && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(e);
      if (res.headersSent || res.destroyed) return res.destroy();
      // The body may be unread, so do not reuse this connection.
      send(res, status, { error: status === 500 ? 'Server error' : e.message }, { Connection: 'close' });
    });
  });
  server.requestTimeout = 2 * 60 * 60_000; // big files on slow Wi-Fi

  // Phones find the PC again after its address changes. The proof shows the reply comes from the
  // paired PC, and it covers the addresses, so nobody else can redirect a phone (and its token).
  const udp = dgram.createSocket({ type: 'udp4', reuseAddr: false });
  udp.on('error', (e) => console.error('Phone search is off:', e.message));
  udp.on('message', async (msg, from) => {
    let ask;
    try { ask = JSON.parse(msg.toString()); } catch { return; }
    if (ask?.app !== 'samepaste' || !/^[0-9a-f]{32}$/.test(ask.nonce)) return;
    const ips = await lanAddresses();
    const reply = { app: 'samepaste', name: os.hostname(), port: server.address().port, ips };
    const device = typeof ask.device === 'string' && q.byId.get(ask.device);
    if (device) {
      reply.proof = crypto.createHmac('sha256', device.token_hash)
        .update(`${ask.nonce}|${reply.port}|${ips.join(',')}`).digest('hex');
    }
    udp.send(JSON.stringify(reply), from.port, from.address);
  });

  const beat = setInterval(() => { for (const s of streams) s.res.write(': beat\n\n'); }, 20_000);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '0.0.0.0', resolve); });
  udp.bind(udpPort);
  try {
    const config = loadConfig(dataDir);
    if (config) cloud = startCloud({ config, db, filesDir, store: { get: (id) => q.item.get(id), add: addItem, remove: removeItem, cleanName, cleanMime }, ...cloudOptions });
  } catch (e) { console.error('The cloud is off:', e.message); }

  return {
    port: server.address().port,
    udp,
    close: async () => {
      clearInterval(beat);
      try { udp.close(); } catch {}
      await cloud?.close();
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      db.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { port } = await startServer({
      port: Number(process.env.SAMEPASTE_PORT) || undefined,
      udpPort: Number(process.env.SAMEPASTE_UDP) || undefined,
      dataDir: process.env.SAMEPASTE_DATA || undefined,
    });
    const [ip] = await lanAddresses();
    console.log(`Samepaste is on.\n  This PC:  http://localhost:${port}\n  Phones:   http://${ip}:${port}\nKeep this window open.`);
  } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? 'Samepaste is already running.' : e);
    process.exit(1);
  }
}
