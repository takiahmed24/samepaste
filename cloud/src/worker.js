// Samepaste cloud: passes locked items between devices. It never holds the key that opens them.
import { DurableObject } from 'cloudflare:workers';

const PART = 1024 * 1024 + 28; // 1 MiB plus nonce and tag
const MAX_PARTS = 25;
const MAX_META = 2_900_000; // 1 MB of text after JSON escaping and base64, with room
const PAGE_BYTES = 4_000_000;
const MAX_TOTAL = 400 * 1024 * 1024;
const DAY = 86_400_000;
const INVITE_LIFE = 10 * 60_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PID = /^[A-Za-z0-9_-]{22}$/;
const COOKIE = '__Host-sp';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const json = (body, status = 200, headers = {}) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});
const fail = (e) => {
  if (!(e instanceof HttpError)) console.error(e);
  return json({ error: e instanceof HttpError ? e.message : 'Server error' }, e instanceof HttpError ? e.status : 500);
};

const enc = new TextEncoder();
const hmacKey = (env) => {
  if (!env.SIGN_KEY || env.SIGN_KEY.length < 32) throw new Error('SIGN_KEY is not set');
  return crypto.subtle.importKey('raw', enc.encode(env.SIGN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
};
const toB64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

async function signToken(env, role, id) {
  const body = `${role}.${id}`;
  return `${body}.${toB64url(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body)))}`;
}

async function readToken(env, req) {
  const token = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '')?.[1]
    ?? /^samepaste,\s*(\S+)$/.exec(req.headers.get('sec-websocket-protocol') ?? '')?.[1]
    ?? new RegExp(`(?:^|;\\s*)${COOKIE}=([^;\\s]+)`).exec(req.headers.get('cookie') ?? '')?.[1];
  const [, role, id, mac] = /^(pc|dev)\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(token ?? '') ?? [];
  if (!mac || !UUID.test(id)) return null;
  const raw = Uint8Array.from(atob(mac.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return await crypto.subtle.verify('HMAC', await hmacKey(env), raw, enc.encode(`${role}.${id}`)) ? { role, id } : null;
}

/** Reads a little past the limit before it refuses: an answer given while the sender is still busy breaks the connection. */
async function readBytes(req, max) {
  const slack = max + 1024 * 1024;
  if (Number(req.headers.get('content-length')) > slack) throw new HttpError(413, 'Too large');
  const parts = [];
  let size = 0;
  for await (const c of req.body ?? []) {
    size += c.length;
    if (size > slack) break;
    if (size <= max) parts.push(c);
  }
  if (size > max) throw new HttpError(413, 'Too large');
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of parts) { out.set(c, at); at += c.length; }
  return out;
}

async function readJson(req, max) {
  if (!/^application\/json\b/.test(req.headers.get('content-type') ?? '')) throw new HttpError(415, 'JSON only');
  let body;
  try { body = JSON.parse(new TextDecoder().decode(await readBytes(req, max))); } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(400, 'Bad JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Bad JSON');
  return body;
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
      const origin = req.headers.get('origin');
      if (origin && origin !== url.origin) throw new HttpError(403, 'Blocked');
      if (['cross-site', 'same-site'].includes(req.headers.get('sec-fetch-site'))) throw new HttpError(403, 'Blocked');
      if (req.method !== 'GET' && !req.headers.get('x-client')) throw new HttpError(403, 'Blocked');

      const space = env.SPACE.get(env.SPACE.idFromName('main'));
      const headers = new Headers(req.headers);
      headers.delete('x-role');
      headers.delete('x-device');
      if (req.method === 'POST' && url.pathname === '/api/claim') {
        const ip = req.headers.get('cf-connecting-ip') ?? 'none';
        if (env.CLAIM_LIMIT && !(await env.CLAIM_LIMIT.limit({ key: ip })).success) throw new HttpError(429, 'Too many tries. Wait a minute.');
        const { pid, name, platform } = await readJson(req, 2000);
        if (typeof pid !== 'string' || !PID.test(pid)) throw new HttpError(400, 'Bad code');
        const got = await space.claim(pid, {
          name: String(name ?? '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) || 'Device',
          platform: ['iphone', 'android'].includes(platform) ? platform : 'other',
        });
        if (!got) throw new HttpError(410, 'This code is used or too old. Make a new one on the PC.');
        const token = await signToken(env, 'dev', got.id);
        if (req.headers.get('x-client') === 'app') return json({ ...got, token });
        return json(got, 200, { 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=34560000` });
      }
      const who = await readToken(env, req);
      if (!who) throw new HttpError(401, 'Not connected');
      headers.set('x-role', who.role);
      headers.set('x-device', who.id);
      return await space.fetch(new Request(req, { headers }));
    } catch (e) { return fail(e); }
  },
};

export class Space extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, meta TEXT, parts INTEGER NOT NULL,
        size INTEGER NOT NULL, state TEXT NOT NULL) WITHOUT ROWID;
      CREATE UNIQUE INDEX IF NOT EXISTS items_seq ON items(seq);
      CREATE TABLE IF NOT EXISTS parts (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (id, n));
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
        created INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (pid TEXT PRIMARY KEY, box TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS totals (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
      INSERT OR IGNORE INTO totals VALUES ('bytes', 0);`);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0]; }
  get maxTotal() { return Number(this.env.MAX_TOTAL) || MAX_TOTAL; }
  lastSeq() { return this.one('SELECT COALESCE(MAX(seq), 0) AS n FROM items').n; }
  addBytes(n) { this.sql.exec("UPDATE totals SET n = n + ? WHERE k = 'bytes'", n); }
  announce() { for (const ws of this.ctx.getWebSockets()) try { ws.send('changed'); } catch {} }

  /** Removes the stored parts of a file. Parts of an unfinished upload count too. */
  dropParts(id) {
    const { n } = this.one('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM parts WHERE id = ?', id);
    if (!n) return;
    this.sql.exec('DELETE FROM parts WHERE id = ?', id);
    this.addBytes(-n);
  }

  /** When the space is full the oldest files leave first, then the oldest texts. Devices keep their own copy. */
  makeRoom(need, keep) {
    let changed = false;
    while (this.one("SELECT n FROM totals WHERE k = 'bytes'").n + need > this.maxTotal) {
      const old = this.one("SELECT id FROM items WHERE state = 'ok' AND parts > 0 AND id <> ? ORDER BY seq LIMIT 1", keep);
      if (old) {
        this.dropParts(old.id);
        this.sql.exec("UPDATE items SET state = 'gone', seq = ? WHERE id = ?", this.lastSeq() + 1, old.id);
      } else {
        const text = this.one('SELECT id, LENGTH(meta) AS len FROM items WHERE meta IS NOT NULL AND id <> ? ORDER BY seq LIMIT 1', keep);
        if (!text) throw new HttpError(507, 'The cloud is full');
        this.sql.exec("UPDATE items SET state = 'gone', meta = NULL, seq = ? WHERE id = ?", this.lastSeq() + 1, text.id);
        this.addBytes(-text.len);
      }
      changed = true;
    }
    if (changed) this.announce();
  }

  invite(pid, box) {
    const now = Date.now();
    this.sql.exec('DELETE FROM invites'); // only the newest code works
    this.sql.exec('INSERT INTO invites VALUES (?,?,?)', pid, box, now + INVITE_LIFE);
    return { expires: now + INVITE_LIFE };
  }

  claim(pid, { name, platform }) {
    const row = this.one('SELECT * FROM invites WHERE pid = ?', pid);
    if (!row) return null;
    this.sql.exec('DELETE FROM invites WHERE pid = ?', pid);
    if (row.expires < Date.now()) return null;
    const id = crypto.randomUUID();
    this.sql.exec('INSERT INTO devices VALUES (?,?,?,?,?)', id, name, platform, Date.now(), Date.now());
    this.announce();
    return { id, name, platform, box: row.box };
  }

  async fetch(req) {
    try { return await this.route(req); } catch (e) { return fail(e); }
  }

  async route(req) {
    const url = new URL(req.url);
    const p = url.pathname.slice(4);
    const m = req.method;
    const pc = req.headers.get('x-role') === 'pc';
    const me = req.headers.get('x-device');
    const device = pc ? { id: me, name: 'PC', platform: 'pc' } : this.one('SELECT * FROM devices WHERE id = ?', me);
    if (!device) throw new HttpError(401, 'This device was removed');
    if (!pc && Date.now() - device.seen > 3_600_000) this.sql.exec('UPDATE devices SET seen = ? WHERE id = ?', Date.now(), me);

    if (m === 'GET' && p === '/me') return json({ id: device.id, name: device.name, platform: device.platform });
    if (m === 'GET' && p === '/events') {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'WebSocket only');
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server, [me]);
      const named = req.headers.get('sec-websocket-protocol')?.startsWith('samepaste');
      return new Response(null, { status: 101, webSocket: client, headers: named ? { 'Sec-WebSocket-Protocol': 'samepaste' } : {} });
    }
    if (m === 'GET' && p === '/sync') return this.sync(Math.max(0, Number.parseInt(url.searchParams.get('since') ?? '0', 10) || 0));
    if (m === 'POST' && p === '/invites') {
      if (!pc) throw new HttpError(403, 'Only on the PC');
      const { pid, box } = await readJson(req, 2000);
      if (typeof pid !== 'string' || !PID.test(pid) || typeof box !== 'string' || box.length !== 80 || !B64.test(box)) throw new HttpError(400, 'Bad invite');
      return json(this.invite(pid, box));
    }
    if (m === 'GET' && p === '/devices') {
      return json(this.sql.exec('SELECT * FROM devices ORDER BY created').toArray()
        .map((d) => ({ ...d, online: this.ctx.getWebSockets(d.id).length > 0 })));
    }

    const [, what, id, n] = /^\/(items|parts|devices)\/([0-9a-f-]{36})(?:\/(\d{1,2}))?$/.exec(p) ?? [];
    if (!what || !UUID.test(id) || (n !== undefined && what !== 'parts')) throw new HttpError(404, 'Not found');
    if (what === 'devices' && m === 'DELETE') {
      if (!pc && id !== me) throw new HttpError(403, 'Only on the PC');
      this.sql.exec('DELETE FROM devices WHERE id = ?', id);
      for (const ws of this.ctx.getWebSockets(id)) try { ws.send('removed'); ws.close(4001, 'removed'); } catch {}
      this.announce();
      return json({ ok: true }, 200, id === me && !pc ? { 'Set-Cookie': `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0` } : {});
    }
    if (what === 'items' && m === 'PUT') return this.putItem(req, id);
    if (what === 'items' && m === 'DELETE') return this.removeItem(id);
    if (what === 'parts' && m === 'PUT' && n !== undefined) return this.putPart(req, id, Number(n));
    if (what === 'parts' && m === 'GET' && n === undefined) {
      return json({ have: this.sql.exec('SELECT n FROM parts WHERE id = ? ORDER BY n', id).toArray().map((r) => r.n) });
    }
    if (what === 'parts' && m === 'GET') {
      const row = this.one("SELECT p.data FROM parts p JOIN items i ON i.id = p.id WHERE p.id = ? AND p.n = ? AND i.state = 'ok'", id, Number(n));
      if (!row) throw new HttpError(404, 'Not found');
      return new Response(row.data, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    throw new HttpError(404, 'Not found');
  }

  sync(since) {
    const items = [];
    let bytes = 0;
    let more = false;
    for (const r of this.sql.exec('SELECT * FROM items WHERE seq > ? ORDER BY seq LIMIT 201', since)) {
      bytes += r.meta?.length ?? 0;
      if (items.length === 200 || (items.length && bytes > PAGE_BYTES)) { more = true; break; }
      items.push(r.state === 'deleted' ? { id: r.id, seq: r.seq, deleted: true }
        : { id: r.id, seq: r.seq, meta: r.meta, parts: r.parts, size: r.size, ...(r.state === 'gone' && { gone: true }) });
    }
    return json({ items, seq: items.at(-1)?.seq ?? this.lastSeq(), more });
  }

  async putItem(req, id) {
    const { meta, parts } = await readJson(req, MAX_META + 200);
    if (typeof meta !== 'string' || meta.length < 40 || meta.length > MAX_META || !B64.test(meta)) throw new HttpError(400, 'Bad item');
    if (!Number.isInteger(parts) || parts < 0 || parts > MAX_PARTS) throw new HttpError(400, 'Bad item');
    // No await from here on: the check and the write must not be split by another request.
    const old = this.one('SELECT seq, state FROM items WHERE id = ?', id);
    if (old) return json({ seq: old.seq, state: old.state });
    const got = this.one('SELECT COUNT(*) AS n, COALESCE(MAX(n), -1) AS top, COALESCE(SUM(LENGTH(data)), 0) AS size FROM parts WHERE id = ?', id);
    if (got.n !== parts || got.top !== parts - 1) throw new HttpError(409, 'Parts are missing');
    this.ctx.storage.transactionSync(() => {
      this.makeRoom(meta.length, id);
      this.sql.exec("INSERT INTO items VALUES (?,?,?,?,?,'ok')", id, this.lastSeq() + 1, meta, parts, got.size);
      this.addBytes(meta.length);
    });
    this.announce();
    return json({ seq: this.lastSeq(), state: 'ok' }, 201);
  }

  async putPart(req, id, n) {
    if (n >= MAX_PARTS) throw new HttpError(413, 'File is over 25 MB');
    const data = await readBytes(req, PART);
    if (data.length < 28) throw new HttpError(400, 'Bad part');
    if (this.one('SELECT 1 AS x FROM items WHERE id = ?', id)) return json({ ok: true, done: true });
    if (this.one('SELECT 1 AS x FROM parts WHERE id = ? AND n = ?', id, n)) return json({ ok: true });
    this.ctx.storage.transactionSync(() => {
      this.makeRoom(data.length, id);
      this.sql.exec('INSERT INTO parts VALUES (?,?,?,?)', id, n, data, Date.now());
      this.addBytes(data.length);
    });
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + DAY);
    return json({ ok: true }, 201);
  }

  removeItem(id) {
    const old = this.one('SELECT state, LENGTH(meta) AS len FROM items WHERE id = ?', id);
    if (old?.state !== 'deleted') {
      this.ctx.storage.transactionSync(() => {
        this.dropParts(id);
        const seq = this.lastSeq() + 1;
        if (old) this.sql.exec("UPDATE items SET state = 'deleted', meta = NULL, parts = 0, size = 0, seq = ? WHERE id = ?", seq, id);
        else this.sql.exec("INSERT INTO items VALUES (?,?,NULL,0,0,'deleted')", id, seq);
        if (old?.len) this.addBytes(-old.len);
      });
      this.announce();
    }
    return json({ ok: true });
  }

  /** Half-sent files are removed after a day. */
  async alarm() {
    const left = this.sql.exec('SELECT p.id, MAX(p.at) AS at FROM parts p LEFT JOIN items i ON i.id = p.id WHERE i.id IS NULL GROUP BY p.id').toArray();
    const old = left.filter((r) => r.at <= Date.now() - DAY);
    this.ctx.storage.transactionSync(() => { for (const r of old) this.dropParts(r.id); });
    if (left.length > old.length) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {} }
}
