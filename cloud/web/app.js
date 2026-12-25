import { MAX_FILE, PART, cleanCode, codeToSecret, importKey, open, openBox, openInvite, openMeta, partAad, partCount, seal, sealMeta } from './lock.js';
import { cleanMime, cleanName, textSize, toItem } from './check.js';
import * as store from './store.js';

const $ = (id) => document.getElementById(id);
const ua = navigator.userAgent;
const platform = /iPhone|iPad|iPod/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1) ? 'iphone'
  : /Android/.test(ua) ? 'android' : 'other';
const homeApp = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const PICTURE = /^image\/(png|jpeg|gif|webp)$/;
const items = new Map();
let have = new Set(); // ids of the files stored on this device
let drops = new Set(); // deletes the cloud has not heard of yet
let key = null;
let me = null;
let seq = 0;
let online = false;
let firstLoad = true;
let useSafari = false;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(method, path, data) {
  const raw = data instanceof Uint8Array;
  const res = await fetch(`/api/${path}`, {
    method,
    signal: AbortSignal.timeout(120_000),
    headers: { 'X-Client': 'web', ...(data !== undefined && { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }) },
    body: data === undefined ? undefined : raw ? data : JSON.stringify(data),
  });
  if (res.ok) return res.headers.get('content-type')?.includes('json') ? res.json() : new Uint8Array(await res.arrayBuffer());
  const { error } = await res.json().catch(() => ({}));
  throw new ApiError(res.status, error ?? 'The cloud did not answer');
}

// ---- small helpers ----
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 2600);
}

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

const withLinks = (text) => text.split(/(https?:\/\/[^\s<>"]+)/).map((part, i) => (i % 2
  ? el('a', { href: part, target: '_blank', rel: 'noopener noreferrer', textContent: part }) : part));

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function timeText(t) {
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Could not copy. Select the text and copy it.'); }
}

function ask(text, yesText = 'Delete') {
  return new Promise((resolve) => {
    $('askText').textContent = text;
    $('askYes').textContent = yesText;
    const dlg = $('askDlg');
    let yes = false;
    $('askYes').onclick = () => { yes = true; dlg.close(); };
    $('askNo').onclick = () => dlg.close();
    dlg.onclose = () => resolve(yes);
    dlg.showModal();
  });
}

const waitingItems = () => [...items.values()].filter((it) => it.waiting).sort((a, b) => a.created - b.created);

function showStatus() {
  const n = waitingItems().filter((it) => !it.refused).length;
  $('status').textContent = !me ? 'Not connected'
    : online ? (n ? `Sending ${n}` : 'On, in sync')
      : n ? `No connection, ${n} waiting` : 'No connection, trying again';
}

// ---- the list ----
const urls = new Map(); // id -> address of a picture shown on the page
const near = new IntersectionObserver((seen) => {
  for (const s of seen) {
    if (!s.isIntersecting) continue;
    near.unobserve(s.target);
    showPicture(s.target).catch(() => {});
  }
}, { rootMargin: '600px' });

async function showPicture(li) {
  const it = items.get(li.dataset.id);
  if (!it) return;
  const data = await fileOf(it);
  if (!data || !li.isConnected || urls.has(it.id)) return;
  const url = URL.createObjectURL(new Blob([data], { type: it.mime }));
  urls.set(it.id, url);
  li.querySelector('.shot').src = url;
}

const stateOf = (it) => [it.waiting ? 'waiting' : '', it.refused ?? '', it.gone ? 'gone' : '', it.kind === 'file' && have.has(it.id) ? 'have' : ''].join('|');

function itemRow(it) {
  const li = el('li', { className: it.platform });
  li.dataset.id = it.id;
  li.dataset.state = stateOf(it);
  if (!firstLoad) li.classList.add('new');
  li.append(el('div', { className: 'from' }, el('span', { textContent: it.device }),
    el('span', { className: 'when', textContent: it.refused ? 'Not sent' : it.waiting ? 'Waiting to be sent' : timeText(it.created) })));
  const acts = el('div', { className: 'acts' });
  if (it.kind === 'text') {
    li.append(el('div', { className: 'body' }, ...withLinks(it.text)));
    acts.append(el('button', { textContent: 'Copy', onclick: () => copy(it.text) }));
  } else {
    const there = have.has(it.id) || !it.gone;
    if (PICTURE.test(it.mime) && there) {
      li.append(el('img', { className: 'shot', alt: it.name }));
      near.observe(li);
    }
    li.append(el('div', { className: 'body', textContent: `${it.name}  (${sizeText(it.size)})` }));
    if (there) acts.append(el('button', { textContent: 'Save', onclick: (e) => save(it, e.currentTarget) }));
    else li.append(el('p', { className: 'note', textContent: 'No longer in the cloud. Devices that saved it still have it.' }));
  }
  if (it.refused) {
    li.append(el('p', { className: 'error', textContent: it.refused }));
    acts.append(el('button', { textContent: 'Try again', onclick: () => {
      delete it.refused;
      store.write((s) => s('items').put(it)).catch(notSaved);
      render();
      sync();
    } }));
  }
  acts.append(el('button', { textContent: 'Delete', onclick: () => remove(it) }));
  li.append(acts);
  return li;
}

function dropRow(li) {
  near.unobserve(li);
  li.remove();
  const url = urls.get(li.dataset.id);
  if (url) { URL.revokeObjectURL(url); urls.delete(li.dataset.id); }
}

function render() {
  const all = [...items.values()].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const old = new Map([...$('list').children].map((li) => [li.dataset.id, li]));
  // Touch only what changed, so scrolling and selected text stay in place.
  const rows = all.map((it) => {
    const row = old.get(it.id);
    if (row?.dataset.state === stateOf(it)) { old.delete(it.id); return row; }
    if (row) { dropRow(row); old.delete(it.id); }
    const fresh = itemRow(it);
    if (row) fresh.classList.remove('new');
    return fresh;
  });
  for (const li of old.values()) dropRow(li);
  rows.forEach((row, i) => { if ($('list').children[i] !== row) $('list').insertBefore(row, $('list').children[i] ?? null); });
  $('empty').hidden = all.length > 0;
  showStatus();
}

const progress = (id, text) => {
  const spot = $('list').querySelector(`li[data-id="${id}"] .when`);
  if (spot) spot.textContent = text;
};

// ---- files ----
const getting = new Map();
/** The bytes of a file: from this device, else from the cloud. Null when nobody has it any more. */
function fileOf(it) {
  if (!getting.has(it.id)) getting.set(it.id, loadFile(it).finally(() => getting.delete(it.id)));
  return getting.get(it.id);
}
async function loadFile(it) {
  const kept = await store.getFile(it.id);
  if (kept) return kept;
  if (it.gone || !key) return null;
  const parts = partCount(it.size);
  const out = new Uint8Array(it.size);
  let at = 0;
  for (let n = 0; n < parts; n++) {
    let sealed;
    try { sealed = await api('GET', `parts/${it.id}/${n}`); } catch (e) {
      if (e.status === 404) sync(); // it left the cloud, the next sync says why
      throw e;
    }
    const plain = await open(key, partAad(it.id, n, parts), sealed);
    if (at + plain.length > it.size) throw new Error('This file was changed on the way');
    out.set(plain, at);
    at += plain.length;
  }
  if (at !== it.size) throw new Error('This file was changed on the way');
  if (!items.has(it.id)) return null; // deleted meanwhile
  try {
    await store.write((s) => s('files').put(out.buffer, it.id));
    have.add(it.id);
    const row = $('list').querySelector(`li[data-id="${it.id}"]`);
    if (row) row.dataset.state = stateOf(it);
  } catch { /* no room on the device: show it now, load it again next time */ }
  return out.buffer;
}

/** New files come down by themselves, so they are here without internet too. Older big ones wait for a tap. */
let fetching = false;
const bad = new Set();
async function fetchNew() {
  if (fetching) return;
  fetching = true;
  try {
    const newest = [...items.values()].filter((it) => it.kind === 'file').sort((a, b) => b.created - a.created).slice(0, 30);
    for (const it of newest) {
      if (!have.has(it.id) && !bad.has(it.id) && !it.gone && !it.waiting && it.size <= 5 * PART) {
        await fileOf(it).catch((e) => {
          if (e.name === 'TypeError' || e.name === 'TimeoutError' || e.status >= 429) throw e;
          bad.add(it.id); // a broken file is not loaded again at every sync, only on a tap
        });
      }
    }
  } catch { /* offline: the next sync tries again */ } finally { fetching = false; }
}

async function save(it, button) {
  const local = have.has(it.id);
  button.disabled = true;
  if (!local) button.textContent = 'Getting it';
  try {
    const data = await fileOf(it);
    if (!data) return toast('No longer in the cloud. Devices that saved it still have it.');
    const file = new File([data], it.name, { type: it.mime });
    if (platform === 'iphone' && navigator.canShare?.({ files: [file] })) {
      // A Home Screen app cannot download. The Share sheet has Save Image and Save to Files.
      try { await navigator.share({ files: [file] }); } catch (e) {
        if (e.name === 'NotAllowedError') toast('Ready. Tap Save again.'); // it took too long to count as your tap
        else if (e.name !== 'AbortError') throw e;
      }
      return;
    }
    const url = URL.createObjectURL(file);
    el('a', { href: url, download: it.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (e) { fail(e); } finally {
    button.disabled = false;
    button.textContent = 'Save';
  }
}

// ---- sending ----
const notSaved = () => toast('This device has no room to keep it');

async function add(list) {
  const fresh = [];
  for (const { item, data } of list) {
    const it = { id: crypto.randomUUID(), device: me.name, platform: me.platform, created: Date.now(), waiting: true, ...item };
    try {
      await store.write((s) => { s('items').put(it); if (data) s('files').put(data, it.id); });
    } catch { notSaved(); continue; }
    items.set(it.id, it);
    if (data) have.add(it.id);
    fresh.push(it.id);
  }
  render();
  if (!fresh.length) return false;
  await sync();
  if (fresh.every((id) => !items.get(id)?.waiting)) toast('Sent');
  else if (!online) toast('Kept here. It is sent when there is internet.');
  return true;
}

async function addText(text) {
  if (textSize(text) > PART) { toast('This text is over 1 MB. Send it as a file.'); return false; }
  return add([{ item: { kind: 'text', text } }]);
}

async function addFiles(files) {
  const list = [];
  for (const f of files) {
    if (f.size > MAX_FILE) { toast(`${f.name || 'This file'} is over 25 MB. Send it on the same Wi-Fi as the PC.`); continue; }
    let data;
    try { data = await f.arrayBuffer(); } catch { toast(`Could not read ${f.name || 'the file'}`); continue; }
    list.push({ item: { kind: 'file', name: cleanName(f.name), mime: cleanMime(f.type), size: data.byteLength }, data });
  }
  return list.length ? add(list) : false;
}

async function push(it) {
  let parts = 0;
  if (it.kind === 'file') {
    const data = await store.getFile(it.id);
    if (!data) throw new ApiError(410, 'The file is not on this device any more');
    parts = partCount(it.size);
    const there = parts ? new Set((await api('GET', `parts/${it.id}`)).have) : new Set();
    for (let n = 0; n < parts; n++) {
      if (there.has(n)) continue;
      if (!items.has(it.id)) return; // deleted while it was being sent
      progress(it.id, `Sending ${Math.round((n / parts) * 100)} %`);
      await api('PUT', `parts/${it.id}/${n}`, await seal(key, partAad(it.id, n, parts), new Uint8Array(data, n * PART, Math.min(PART, it.size - n * PART))));
    }
  }
  const { kind, text = null, name = null, mime = null, size = null, device, platform: from, created } = it;
  const meta = await sealMeta(key, it.id, { kind, text, name, mime, size, device, platform: from, created });
  if (!items.has(it.id)) return;
  const { state } = await api('PUT', `items/${it.id}`, { meta, parts });
  if (!items.has(it.id)) return;
  if (state === 'deleted') return forget(it.id);
  delete it.waiting;
  await store.write((s) => s('items').put(it));
}

function forget(id) {
  items.delete(id);
  have.delete(id);
  return store.write((s) => { s('items').delete(id); s('files').delete(id); });
}

async function remove(it) {
  if (!await ask(it.waiting ? 'Delete this? It has not been sent yet.' : 'Delete this from every device?')) return;
  items.delete(it.id);
  have.delete(it.id);
  drops.add(it.id); // also for a waiting one: it may be on its way right now
  await store.write((s) => { s('items').delete(it.id); s('files').delete(it.id); s('drops').put(1, it.id); }).catch(notSaved);
  render();
  await sync();
  if (me) toast(online ? 'Deleted' : 'Deleted here. The others follow when there is internet.');
}

// ---- sync ----
async function pull() {
  let page;
  do {
    page = await api('GET', `sync?since=${seq}`);
    const put = [], del = [];
    for (const row of page.items) {
      const known = items.get(row.id);
      if (row.deleted) { if (known) del.push(row.id); continue; }
      if (drops.has(row.id)) continue;
      if (known) {
        // The cloud made room. What is on this device stays.
        if (row.gone && known.kind === 'file' && !known.gone) put.push({ ...known, gone: true });
        continue;
      }
      if (row.meta === null) continue;
      let it = null;
      try { it = toItem(row, await openMeta(key, row.id, row.meta)); } catch { /* cannot be opened: skip it, keep going */ }
      if (it && !(row.gone && it.kind === 'file')) put.push(it);
    }
    if (!me) return; // removed while this was running
    const next = Math.max(seq, page.seq);
    // Items and the place in the list are kept together, so a stop in between loses nothing.
    const real = put.filter((it) => !drops.has(it.id));
    await store.write((s) => {
      for (const it of real) s('items').put(it);
      for (const id of del) { s('items').delete(id); s('files').delete(id); }
      s('info').put(next, 'seq');
    });
    for (const it of real) if (!drops.has(it.id)) items.set(it.id, it);
    for (const id of del) { items.delete(id); have.delete(id); }
    seq = next;
  } while (page.more);
}

let syncing = null;
let again = false;
/** Never throws. Runs once at a time; a call during a run makes it go round again. */
function sync() {
  if (!me || !key) return Promise.resolve();
  if (syncing) { again = true; return syncing; }
  syncing = (async () => {
    try {
      do {
        again = false;
        for (const id of [...drops]) {
          await api('DELETE', `items/${id}`);
          await store.write((s) => s('drops').delete(id));
          drops.delete(id);
        }
        await pull(); // first, so a delete made elsewhere wins over a waiting item
        online = true;
        render();
        for (const it of waitingItems()) {
          if (it.refused || !items.has(it.id)) continue;
          try { await push(it); } catch (e) {
            if (!e.status || [401, 408, 409, 429].includes(e.status) || (e.status >= 500 && e.status !== 507)) throw e;
            it.refused = e.message;
            if (items.has(it.id)) await store.write((s) => s('items').put(it));
          }
          render();
        }
      } while (again);
      firstLoad = false;
      fetchNew();
    } catch (e) {
      if (e.status === 401) await unpaired(e.message);
      else {
        online = false;
        render();
        retryLater();
      }
    }
  })().finally(() => { syncing = null; });
  return syncing;
}

// ---- live connection ----
let socket = null;
let pingTimer = null;
let retryTimer = null;
let fails = 0;

function closeSocket() {
  clearInterval(pingTimer);
  if (!socket) return;
  socket.onopen = socket.onmessage = socket.onclose = null;
  socket.close();
  socket = null;
}
function retryLater() {
  if (!me || document.hidden) return; // coming back to the page starts it again
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, Math.min(30_000, 1500 * 2 ** fails++));
}

/** Syncs, then listens. If listening is not possible it still syncs again at every retry. */
async function connect() {
  clearTimeout(retryTimer);
  closeSocket();
  await sync();
  if (!me || !online || socket || document.hidden) return;
  const ws = socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/events`);
  let answered = true;
  ws.onopen = () => {
    fails = 0;
    sync(); // something may have come in between
    pingTimer = setInterval(() => {
      if (!answered) { closeSocket(); online = false; showStatus(); return retryLater(); }
      answered = false;
      ws.send('ping');
    }, 25_000);
  };
  ws.onmessage = (e) => {
    answered = true;
    if (e.data === 'changed') { sync(); if ($('devicesDlg').open) showDevices().catch(() => {}); }
    if (e.data === 'removed') unpaired('This device was removed');
  };
  ws.onclose = () => { closeSocket(); retryLater(); };
}

// iPhones freeze the page in the background, so catch up when it comes back.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(retryTimer); return; }
  fails = 0;
  if (me) connect();
});
addEventListener('online', () => { fails = 0; if (me) connect(); });
addEventListener('offline', () => { closeSocket(); online = false; showStatus(); });

function fail(e) {
  if (e.status === 401) return unpaired(e.message);
  toast(e.status ? e.message : e.name === 'OperationError' ? 'This one cannot be opened on this device' : /changed on the way/.test(e.message) ? e.message : 'No connection right now');
}

// ---- connecting this device ----
function show(view) {
  for (const id of ['homeView', 'pairView', 'appView']) $(id).hidden = id !== view;
  $('devicesBtn').hidden = view !== 'appView';
  showStatus();
}

/** Forgets the key and what came from others. Things not sent yet stay and go out after connecting again. */
async function wipe() {
  const keep = new Set(waitingItems().map((it) => it.id));
  await store.write((s) => {
    s('info').clear();
    s('drops').clear();
    for (const id of items.keys()) if (!keep.has(id)) { s('items').delete(id); s('files').delete(id); }
  });
  for (const id of [...items.keys()]) if (!keep.has(id)) { items.delete(id); have.delete(id); }
  drops = new Set();
}

async function unpaired(why) {
  if (!me) return;
  me = null;
  key = null;
  seq = 0;
  online = false;
  closeSocket();
  clearTimeout(retryTimer);
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  if (/removed/i.test(why)) await wipe().catch(() => {});
  else await store.write((s) => { s('info').clear(); }).catch(() => {});
  render();
  showPairing();
  toast(why === 'left' ? 'Disconnected' : /removed/i.test(why) ? 'This device was removed' : 'Connect this device again');
}

function showPairing() {
  const code = cleanCode(location.hash);
  if (platform === 'iphone' && !homeApp && !useSafari) {
    // Safari and the Home Screen app do not share storage, so the code must be used in the Home Screen app.
    $('homeCopy').hidden = !code;
    $('homeNoCode').hidden = !!code;
    $('homeCode').textContent = code ? grouped(code) : '';
    return show('homeView');
  }
  $('code').value = code ? grouped(code) : '';
  $('deviceName').value ||= { iphone: 'iPhone', android: 'Android' }[platform] ?? 'Laptop';
  $('openApp').hidden = platform !== 'android' || !code;
  if (code) $('openApp').href = `intent://join/${code}?at=${encodeURIComponent(location.origin)}#Intent;scheme=samepaste;package=com.takiapps.samepaste;end`;
  show('pairView');
}
const grouped = (code) => code.match(/.{1,4}/g).join(' ');

$('copyCode').onclick = () => copy($('homeCode').textContent);
$('stayHere').onclick = () => { useSafari = true; showPairing(); };
$('pasteCode').onclick = async () => {
  let text;
  try { text = await navigator.clipboard.readText(); } catch { $('pairError').textContent = 'Hold your finger on the code box and choose Paste.'; return; }
  const code = cleanCode(text);
  $('pairError').textContent = code ? '' : 'There is no Samepaste code on the clipboard. Copy the code again.';
  if (code) $('code').value = grouped(code);
};

$('pairForm').onsubmit = async (e) => {
  e.preventDefault();
  const code = cleanCode($('code').value);
  $('pairError').textContent = code ? '' : 'The code has 26 letters and numbers. Check it.';
  if (!code) return;
  $('joinBtn').disabled = true;
  try {
    const { pid, boxKey } = await openInvite(codeToSecret(code));
    const got = await api('POST', 'claim', { pid, name: $('deviceName').value, platform });
    const raw = await openBox(boxKey, pid, got.box);
    const newKey = await importKey(raw);
    raw.fill(0);
    const who = { id: got.id, name: got.name, platform: got.platform };
    await store.write((s) => { s('info').put(newKey, 'key'); s('info').put(who, 'me'); s('info').put(0, 'seq'); });
    key = newKey;
    me = who;
    seq = 0;
    $('code').value = '';
    history.replaceState(null, '', '/');
    navigator.storage?.persist?.().catch(() => {});
    firstLoad = true;
    show('appView');
    toast('Connected');
    connect();
  } catch (err) {
    $('pairError').textContent = err instanceof ApiError ? err.message
      : err.name === 'OperationError' ? 'This code does not fit. Make a new one on the PC.' : 'No connection. Check the internet and try again.';
  } finally { $('joinBtn').disabled = false; }
};
addEventListener('hashchange', () => { if (!me) showPairing(); else history.replaceState(null, '', '/'); });

// ---- buttons ----
$('pasteBtn').onclick = async () => {
  let found;
  try { found = await navigator.clipboard.read(); } catch {
    $('text').focus();
    return toast('Hold your finger on the text box and choose Paste.');
  }
  const files = [];
  let text = '';
  try {
    for (const c of found) {
      const type = c.types.find((t) => PICTURE.test(t));
      if (type) {
        const blob = await c.getType(type);
        const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '.');
        files.push(new File([blob], `Picture ${stamp}${files.length ? ` ${files.length + 1}` : ''}.${type.slice(6).replace('jpeg', 'jpg')}`, { type }));
      } else {
        const plain = c.types.find((t) => t === 'text/plain') ?? c.types.find((t) => t === 'text/uri-list');
        if (plain) text += (text ? '\n' : '') + await (await c.getType(plain)).text();
      }
    }
  } catch { return toast('Could not read the clipboard. Copy it again.'); }
  if (files.length) await addFiles(files);
  if (text.trim()) await addText(text);
  if (!files.length && !text.trim()) toast('Nothing to paste. For files use Add photo or file.');
};

$('compose').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('text').value;
  if (!text.trim()) return $('text').focus();
  if (textSize(text) <= PART) $('text').value = '';
  await addText(text);
};
$('text').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('compose').requestSubmit(); };
$('attach').onclick = () => $('files').click();
$('files').onchange = () => { const list = [...$('files').files]; $('files').value = ''; addFiles(list); };
document.addEventListener('paste', (e) => {
  if (!me || !e.clipboardData.files.length) return;
  e.preventDefault();
  addFiles([...e.clipboardData.files]);
});
addEventListener('dragover', (e) => { if (me) { e.preventDefault(); $('compose').classList.add('drop'); } });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('compose').classList.remove('drop'); });
addEventListener('drop', (e) => {
  if (!me) return;
  $('compose').classList.remove('drop');
  if (e.dataTransfer.files.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); }
});

async function showDevices() {
  const list = await api('GET', 'devices');
  $('deviceList').replaceChildren(
    el('li', { textContent: 'PC (keeps everything)' }),
    ...list.map((d) => el('li', { textContent: d.id === me?.id ? `${d.name}: this device` : `${d.name}: ${d.online ? 'open now' : `last seen ${timeText(d.seen)}`}` })),
  );
}
$('devicesBtn').onclick = () => showDevices().then(() => $('devicesDlg').showModal(), fail);
$('closeDevices').onclick = () => $('devicesDlg').close();
$('leave').onclick = async () => {
  if (!await ask('Disconnect this device? Its copy of the list is cleared. The other devices keep everything.', 'Disconnect')) return;
  try {
    closeSocket();
    await api('DELETE', `devices/${me.id}`);
    await wipe();
    await unpaired('left');
  } catch (e) { fail(e); if (me) retryLater(); }
};

// ---- opening without internet, and new versions of the page ----
async function keepPage() {
  if (!('serviceWorker' in navigator)) return;
  const hadOne = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadOne || reloading || $('text').value || !$('pairView').hidden) return;
    reloading = true;
    location.reload();
  });
  const reg = await navigator.serviceWorker.register('/sw.js');
  if (hadOne) reg.waiting?.postMessage('use-new');
}

async function start() {
  try {
    const [k, who, at, list, files, gone] = await Promise.all([store.getInfo('key'), store.getInfo('me'), store.getInfo('seq'),
      store.allItems(), store.fileIds(), store.allDrops()]);
    for (const it of list) items.set(it.id, it);
    have = new Set(files);
    drops = new Set(gone);
    if (k && who) { key = k; me = who; seq = at ?? 0; }
  } catch {
    $('status').textContent = 'This browser does not let the page keep anything. Turn off private browsing.';
    return;
  }
  keepPage().catch(() => {});
  if (!me) return showPairing();
  if (location.hash) history.replaceState(null, '', '/');
  show('appView');
  render();
  connect();
}
start();
