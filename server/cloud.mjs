// The PC side of the cloud: locks and opens items, and keeps this PC and the cloud the same.
// Without data/cloud.json nothing here runs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PART = 1024 * 1024;
export const MAX_CLOUD_FILE = 25 * PART;
const MAX_META = 2_900_000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// ---- locking: the same bytes as the web page and the Android app (test/vectors.json) ----
export function seal(key, aad, plain, nonce = crypto.randomBytes(12)) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(aad));
  return Buffer.concat([nonce, c.update(plain), c.final(), c.getAuthTag()]);
}
export function open(key, aad, data) {
  if (data.length < 28) throw new Error('Too short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(-16));
  return Buffer.concat([d.update(data.subarray(12, -16)), d.final()]);
}
export const metaAad = (id) => `sp1|meta|${id}`;
export const partAad = (id, n, count) => `sp1|part|${id}|${n}|${count}`;

export function codeOf(secret) {
  let bits = '';
  for (const b of secret) bits += b.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g).map((g) => ALPHABET[Number.parseInt(g.padEnd(5, '0'), 2)]).join('');
}
export function inviteKeys(secret) {
  const derive = (info, size) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), info, size));
  return { pid: derive('sp1 pid', 16).toString('base64url'), boxKey: derive('sp1 box', 32) };
}

// ---- settings ----
export function loadConfig(dataDir) {
  const file = path.join(dataDir, 'cloud.json');
  if (!fs.existsSync(file)) return null;
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  const url = new URL(c.url);
  const key = Buffer.from(String(c.spaceKey), 'base64url');
  const here = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !here) throw new Error('cloud.json: the address must start with https://');
  if (key.length !== 32 || !UUID.test(c.device) || String(c.signKey).length < 32) throw new Error('cloud.json is damaged');
  return { url: url.origin, key, signKey: c.signKey, device: c.device };
}

/** Makes data/cloud.json. Run again it only changes the address: new keys would lock every device out. */
export function setup(dataDir, address) {
  const file = path.join(dataDir, 'cloud.json');
  const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {
    signKey: crypto.randomBytes(32).toString('base64url'),
    device: crypto.randomUUID(),
    spaceKey: crypto.randomBytes(32).toString('base64url'),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const temp = `${file}.new`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...old, url: new URL(address).origin }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  return loadConfig(dataDir);
}

class CloudError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** An item that can never be read or sent. It is skipped, the rest goes on. */
class BadItem extends Error {}

/**
 * store: { get(id), add(who, item), remove(id), cleanName(name), cleanMime(mime) }
 * add and remove change this PC only; they must be synchronous.
 */
export function startCloud({ config, db, filesDir, store, log = console.error, retry = 2000 }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloud_state (id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS cloud_info (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS cloud_drops (id TEXT PRIMARY KEY) WITHOUT ROWID;`);
  const q = {
    info: db.prepare('SELECT v FROM cloud_info WHERE k = ?'),
    setInfo: db.prepare('INSERT OR REPLACE INTO cloud_info VALUES (?,?)'),
    setState: db.prepare('INSERT OR REPLACE INTO cloud_state VALUES (?,?)'),
    // in = the cloud has or had it, deleted = deleted in both, bad / local = skipped
    todo: db.prepare(`SELECT i.* FROM items i LEFT JOIN cloud_state c ON c.id = i.id
      WHERE c.id IS NULL OR (i.deleted = 1 AND c.state <> 'deleted') ORDER BY i.seq LIMIT 1`),
    drops: db.prepare('SELECT id FROM cloud_drops'),
    addDrop: db.prepare('INSERT OR IGNORE INTO cloud_drops VALUES (?)'),
    endDrop: db.prepare('DELETE FROM cloud_drops WHERE id = ?'),
  };
  const forget = () => db.exec("DELETE FROM cloud_state; DELETE FROM cloud_info WHERE k = 'cursor';");
  const space = crypto.createHash('sha256').update(`${config.url}|`).update(config.key).digest('hex');
  if (q.info.get('space')?.v !== space) { forget(); q.setInfo.run('space', space); }

  const body = `pc.${config.device}`;
  const token = `${body}.${crypto.createHmac('sha256', config.signKey).update(body).digest('base64url')}`;
  const stop = new AbortController();
  const status = { ok: false, error: null };
  let running = null, again = false, fails = 0, timer = null, socket = null, socketTimer = null, socketFails = 0;
  let known = []; // last device list, for when the cloud cannot be reached

  async function api(method, p, { data, timeout = 120_000 } = {}) {
    const raw = Buffer.isBuffer(data);
    const res = await fetch(`${config.url}/api/${p}`, {
      method, redirect: 'error', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
      body: data === undefined ? undefined : raw ? data : JSON.stringify(data),
      headers: { Authorization: `Bearer ${token}`, 'X-Client': 'app',
        ...(data !== undefined && { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }) },
    });
    if (res.ok) return res.headers.get('content-type')?.includes('json') ? res.json() : Buffer.from(await res.arrayBuffer());
    const { error } = await res.json().catch(() => ({}));
    throw new CloudError(res.status, error ?? `The cloud answered ${res.status}`);
  }

  // ---- cloud to PC ----
  function readMeta(row) {
    let m;
    try { m = JSON.parse(open(config.key, metaAad(row.id), Buffer.from(row.meta, 'base64')).toString('utf8')); } catch { throw new BadItem('wrong key or changed'); }
    const who = {
      name: String(m?.device ?? '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) || 'Device',
      platform: ['iphone', 'android', 'pc'].includes(m?.platform) ? m.platform : 'other',
    };
    if (m?.kind === 'text' && typeof m.text === 'string' && m.text.trim() && Buffer.byteLength(m.text) <= PART) {
      return { who, item: { id: row.id, kind: 'text', text: m.text, created: m.created } };
    }
    if (m?.kind === 'file' && Number.isSafeInteger(m.size) && m.size >= 0 && m.size <= MAX_CLOUD_FILE
      && row.parts === (row.gone ? row.parts : Math.ceil(m.size / PART))) {
      return { who, item: { id: row.id, kind: 'file', name: store.cleanName(m.name), mime: store.cleanMime(m.mime), size: m.size, created: m.created } };
    }
    throw new BadItem('not a known kind');
  }

  async function fetchFile({ id, parts }, size) {
    const temp = path.join(filesDir, `${id}.cloud.part`);
    const out = await fs.promises.open(temp, 'w');
    try {
      let got = 0;
      for (let n = 0; n < parts; n++) {
        const data = await api('GET', `parts/${id}/${n}`);
        let plain;
        try { plain = open(config.key, partAad(id, n, parts), data); } catch { throw new BadItem('a part was changed'); }
        got += plain.length;
        await out.writeFile(plain);
      }
      if (got !== size) throw new BadItem('wrong size');
      await out.close();
      return temp;
    } catch (e) {
      await out.close().catch(() => {});
      fs.rmSync(temp, { force: true });
      throw e;
    }
  }

  async function take(row) {
    if (!UUID.test(row.id)) return;
    if (row.deleted) {
      store.remove(row.id);
      q.setState.run(row.id, 'deleted');
      return;
    }
    if (store.get(row.id) || row.meta === null) { q.setState.run(row.id, 'in'); return; }
    try {
      const { who, item } = readMeta(row);
      if (item.kind === 'file') {
        if (row.gone) { q.setState.run(row.id, 'in'); return; }
        const temp = await fetchFile(row, item.size);
        // The same file may have come over the Wi-Fi meanwhile.
        if (store.get(row.id)) fs.rmSync(temp, { force: true });
        else { fs.renameSync(temp, path.join(filesDir, row.id)); store.add(who, item); }
      } else store.add(who, item);
      q.setState.run(row.id, 'in');
    } catch (e) {
      if (e instanceof BadItem) {
        q.setState.run(row.id, 'bad');
        log(`Cloud: skipped item ${row.id} (${e.message})`);
      } else if (e.status !== 404) throw e; // 404: it just left the cloud, a newer line in the list says so
    }
  }

  async function pull() {
    for (;;) {
      const since = Number(q.info.get('cursor')?.v ?? 0);
      const page = await api('GET', `sync?since=${since}`);
      if (page.seq < since) { forget(); continue; } // the cloud was emptied: send everything again
      for (const row of page.items) {
        await take(row);
        q.setInfo.run('cursor', String(row.seq));
      }
      if (!page.more) return;
    }
  }

  // ---- PC to cloud ----
  async function give(it) {
    if (it.deleted) {
      await api('DELETE', `items/${it.id}`);
      return 'deleted';
    }
    const { kind, text, name, mime, size, device, platform, created } = it;
    const meta = seal(config.key, metaAad(it.id), JSON.stringify({ kind, text, name, mime, size, device, platform, created })).toString('base64');
    if (meta.length > MAX_META || (kind === 'file' && size > MAX_CLOUD_FILE)) return 'local';
    let parts = 0;
    if (kind === 'file') {
      parts = Math.ceil(size / PART);
      let file;
      try { file = await fs.promises.open(path.join(filesDir, it.id)); } catch (e) {
        if (e.code === 'ENOENT') return 'local';
        throw e;
      }
      try {
        const have = new Set((await api('GET', `parts/${it.id}`)).have);
        for (let n = 0; n < parts; n++) {
          if (have.has(n)) continue;
          const buf = Buffer.alloc(Math.min(PART, size - n * PART));
          const { bytesRead } = await file.read(buf, 0, buf.length, n * PART);
          if (bytesRead !== buf.length) return 'local';
          if (store.get(it.id).deleted) return null; // deleted while sending: the next round tells the cloud
          await api('PUT', `parts/${it.id}/${n}`, { data: seal(config.key, partAad(it.id, n, parts), buf) });
        }
      } finally { await file.close(); }
      if (store.get(it.id).deleted) return null;
    }
    await api('PUT', `items/${it.id}`, { data: { meta, parts } });
    return 'in';
  }

  async function push() {
    for (const { id } of q.drops.all()) {
      await api('DELETE', `devices/${id}`);
      q.endDrop.run(id);
    }
    for (let it; (it = q.todo.get());) {
      let state;
      try { state = await give(it); } catch (e) {
        if (![400, 413].includes(e.status)) throw e;
        log(`Cloud: ${it.id} stays on the Wi-Fi (${e.message})`);
        state = it.deleted ? 'deleted' : 'local';
      }
      if (state) q.setState.run(it.id, state);
    }
  }

  // ---- when to run ----
  function kick() {
    if (stop.signal.aborted) return;
    if (running) { again = true; return; }
    clearTimeout(timer);
    running = (async () => {
      try {
        do { again = false; await pull(); await push(); } while (again);
        if (status.error) log('Cloud: connected again.');
        Object.assign(status, { ok: true, error: null });
        fails = 0;
      } catch (e) {
        if (stop.signal.aborted) return;
        const error = e.status === 401 ? 'The cloud does not accept this PC.' : e.status ? e.message : 'The cloud cannot be reached.';
        if (status.error !== error) log(`Cloud: ${error}${e.status ? '' : ` (${e.cause?.code ?? e.message})`} Trying again.`);
        Object.assign(status, { ok: false, error });
        timer = setTimeout(kick, Math.min(retry * 2 ** fails++, 5 * 60_000));
      } finally { running = null; }
    })();
  }

  function listen() {
    if (stop.signal.aborted) return;
    const ws = new WebSocket(`${config.url.replace(/^http/, 'ws')}/api/events`, ['samepaste', token]);
    socket = ws;
    let heard = Date.now();
    const beat = setInterval(() => {
      if (Date.now() - heard > 100_000) return end();
      if (ws.readyState === WebSocket.OPEN) ws.send('ping');
    }, 45_000);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(beat);
      try { ws.close(); } catch {}
      if (!stop.signal.aborted) socketTimer = setTimeout(listen, Math.min(retry * 2 ** socketFails++, 5 * 60_000));
    };
    ws.onopen = () => { heard = Date.now(); socketFails = 0; fails = 0; kick(); };
    ws.onmessage = (e) => { heard = Date.now(); if (e.data === 'changed') kick(); };
    ws.onclose = end;
    ws.onerror = end;
  }

  kick();
  listen();

  return {
    kick, status,
    async invite() {
      const secret = crypto.randomBytes(16);
      const { pid, boxKey } = inviteKeys(secret);
      const box = seal(boxKey, `sp1|box|${pid}`, config.key).toString('base64');
      const { expires } = await api('POST', 'invites', { data: { pid, box }, timeout: 8000 });
      const code = codeOf(secret);
      return { code: code.match(/.{1,4}/g).join(' '), link: `${config.url}/#${code}`, expires };
    },
    async devices() {
      try { known = await api('GET', 'devices', { timeout: 4000 }); } catch { known = known.map((d) => ({ ...d, online: false })); }
      const leaving = new Set(q.drops.all().map((r) => r.id));
      return known.filter((d) => !leaving.has(d.id));
    },
    /** Kept until the cloud confirms it, also when the PC restarts in between. */
    dropDevice(id) { known = known.filter((d) => d.id !== id); q.addDrop.run(id); kick(); },
    async close() {
      stop.abort();
      clearTimeout(timer);
      clearTimeout(socketTimer);
      try { socket?.close(); } catch {}
      await running;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = process.env.SAMEPASTE_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const [, , what, address] = process.argv;
  if (what === 'setup' && address) {
    console.log(`Cloud address saved: ${setup(dataDir, address).url}\nRestart the Samepaste window.`);
  } else if (what === 'sign-key') {
    // For: node server/cloud.mjs sign-key | npx wrangler secret put SIGN_KEY
    const config = loadConfig(dataDir);
    if (!config) { console.error('Run setup first.'); process.exit(1); }
    process.stdout.write(config.signKey);
  } else {
    console.error('Use: node server/cloud.mjs setup https://<address of the cloud>');
    process.exit(1);
  }
}
