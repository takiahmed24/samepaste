const $ = (id) => document.getElementById(id);
const ua = navigator.userAgent;
const platform = /iPhone|iPad|iPod/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1) ? 'iphone'
  : /Android/.test(ua) ? 'android' : 'other';
const items = new Map();
let seq = 0;
let me = null;
let online = false;
let stream = null;
let syncing = null;
let again = false;
let firstLoad = true;

// Text written while the PC is off waits here.
const loadOutbox = () => { try { return JSON.parse(localStorage.getItem('outbox')) ?? []; } catch { return []; } };
const saveOutbox = (list) => localStorage.setItem('outbox', JSON.stringify(list));

function uuid() { // randomUUID needs https, this page is plain http on the home network
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'X-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? 'Something went wrong'), { status: res.status });
  return data;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 2200);
}

function showStatus() {
  const waiting = loadOutbox().length;
  $('status').textContent = !me ? 'Not connected' : online ? 'On, in sync'
    : waiting ? `PC is off, ${waiting} waiting` : 'PC is off, trying again';
}

function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

function withLinks(text) {
  return text.split(/(https?:\/\/[^\s<>"]+)/).map((part, i) => (i % 2
    ? el('a', { href: part, target: '_blank', rel: 'noopener noreferrer', textContent: part }) : part));
}

const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function timeText(t) {
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

async function copy(text) {
  if (window.isSecureContext && navigator.clipboard) await navigator.clipboard.writeText(text);
  else {
    const box = el('textarea', { value: text, readOnly: true, className: 'hide' });
    document.body.append(box);
    box.select();
    box.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    box.remove();
    if (!ok) return toast('Could not copy. Select the text and copy it.');
  }
  toast('Copied');
}

function ask(text) {
  return new Promise((resolve) => {
    $('askText').textContent = text;
    const dlg = $('askDlg');
    let yes = false;
    $('askYes').onclick = () => { yes = true; dlg.close(); };
    $('askNo').onclick = () => dlg.close();
    dlg.onclose = () => resolve(yes);
    dlg.showModal();
  });
}

function itemRow(it) {
  const li = el('li', { className: it.platform });
  li.dataset.id = it.id;
  if (!firstLoad) li.classList.add('new');
  li.append(el('div', { className: 'from' }, el('span', { textContent: it.device }), el('span', { textContent: it.waiting ? 'Waiting for the PC' : timeText(it.created) })));
  const acts = el('div', { className: 'acts' });
  if (it.kind === 'text') {
    li.append(el('div', { className: 'body' }, ...withLinks(it.text)));
    acts.append(el('button', { textContent: 'Copy', onclick: () => copy(it.text) }));
  } else {
    if (/^image\/(png|jpeg|gif|webp)$/.test(it.mime)) {
      li.append(el('a', { href: `/api/files/${it.id}`, target: '_blank' }, el('img', { className: 'shot', loading: 'lazy', src: `/api/files/${it.id}`, alt: it.name })));
    }
    li.append(el('div', { className: 'body', textContent: `${it.name}  (${sizeText(it.size)})` }));
    acts.append(el('a', { href: `/api/files/${it.id}?dl=1`, download: it.name, textContent: 'Save' }));
  }
  acts.append(el('button', { textContent: 'Delete', onclick: () => remove(it) }));
  li.append(acts);
  return li;
}

async function remove(it) {
  if (it.waiting) {
    if (await ask('Delete this? It has not been sent yet.')) { saveOutbox(loadOutbox().filter((o) => o.id !== it.id)); render(); }
    return;
  }
  if (!await ask('Delete this from every device?')) return;
  try { await api('DELETE', `/api/items/${it.id}`); await sync(); toast('Deleted'); } catch (e) { fail(e); }
}

function render() {
  const waiting = loadOutbox().filter((o) => !items.has(o.id))
    .map((o) => ({ ...o, kind: 'text', device: me?.name ?? 'This device', platform: me?.platform ?? platform, waiting: true }));
  const all = [...items.values(), ...waiting].sort((a, b) => b.created - a.created);
  const old = new Map([...$('list').children].map((li) => [li.dataset.id, li]));
  const rows = all.map((it) => {
    const row = old.get(it.id);
    return row && !row.dataset.waiting && !it.waiting ? row : itemRow(it);
  });
  rows.forEach((row, i) => { if (all[i].waiting) row.dataset.waiting = '1'; });
  // Touch only what changed, so scrolling and selected text stay in place.
  for (const [id, li] of old) if (!rows.includes(li)) { li.remove(); old.delete(id); }
  rows.forEach((row, i) => { if ($('list').children[i] !== row) $('list').insertBefore(row, $('list').children[i] ?? null); });
  $('empty').hidden = all.length > 0;
  showStatus();
}

function fail(e) {
  if (e.status === 401) return unpaired();
  toast(e.status ? e.message : 'The PC is off or not on this Wi-Fi');
}

function sync() {
  if (syncing) { again = true; return syncing; }
  syncing = (async () => {
    do {
      again = false;
      for (const o of loadOutbox()) {
        try { await api('POST', '/api/items', o); } catch (e) {
          if (!e.status || e.status === 401 || e.status >= 500) throw e;
          toast(e.message); // the PC refused this one for good
        }
        saveOutbox(loadOutbox().filter((x) => x.id !== o.id));
      }
      let page;
      do {
        page = await api('GET', `/api/sync?since=${seq}`);
        for (const it of page.items) {
          if (it.deleted) items.delete(it.id); else items.set(it.id, it);
          seq = Math.max(seq, it.seq);
        }
      } while (page.more);
      render();
      firstLoad = false;
    } while (again);
  })().finally(() => { syncing = null; });
  return syncing;
}

function listen() {
  stream?.close();
  stream = new EventSource('/api/events');
  stream.onmessage = () => { online = true; showStatus(); sync().catch(fail); if ($('devicesDlg').open) showDevices(); };
  stream.onerror = () => {
    online = false;
    showStatus();
    stream.close();
    setTimeout(() => start().catch(() => {}), 3000);
  };
}

function unpaired() {
  me = null;
  online = false;
  stream?.close();
  items.clear();
  seq = 0;
  $('list').replaceChildren();
  $('appView').hidden = true;
  $('devicesBtn').hidden = true;
  $('pairView').hidden = false;
  $('homeTip').hidden = platform !== 'iphone' || navigator.standalone === true;
  $('deviceName').value ||= { iphone: 'iPhone', android: 'Android' }[platform] ?? 'Laptop';
  showStatus();
}

let starting = false;
async function start() {
  if (starting) return;
  starting = true;
  try {
    const info = await api('GET', '/api/me');
    if (!info.paired) return unpaired();
    me = info;
    $('pairView').hidden = true;
    $('appView').hidden = false;
    $('devicesBtn').hidden = false;
    $('addDevice').hidden = !me.local;
    listen();
  } catch {
    online = false;
    showStatus();
    setTimeout(start, 3000);
  } finally { starting = false; }
}

$('pairForm').onsubmit = async (e) => {
  e.preventDefault();
  $('pairError').textContent = '';
  try {
    await api('POST', '/api/pair', { code: $('code').value.trim(), name: $('deviceName').value, platform });
    $('code').value = '';
    await start();
    toast('Connected');
  } catch (err) { $('pairError').textContent = err.status ? err.message : 'The PC is off or not on this Wi-Fi.'; }
};

$('compose').onsubmit = (e) => {
  e.preventDefault();
  const text = $('text').value;
  if (!text.trim()) return $('text').focus();
  saveOutbox([...loadOutbox(), { id: uuid(), text, created: Date.now() }]);
  $('text').value = '';
  render();
  sync().then(() => toast('Sent'), fail);
};
$('text').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('compose').requestSubmit(); };

function sendFile(file) {
  const bar = el('progress', { max: 1, value: 0 });
  const label = el('div', { textContent: `Sending ${file.name}` });
  const row = el('div', { className: 'up' }, label, bar);
  $('uploads').append(row);
  const id = uuid();
  const created = Date.now();
  const go = () => {
    const x = new XMLHttpRequest();
    x.open('PUT', `/api/files/${id}`);
    x.setRequestHeader('X-Client', 'web');
    x.setRequestHeader('X-Name', encodeURIComponent(file.name || 'file'));
    x.setRequestHeader('X-Created', created);
    x.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable) bar.value = e.loaded / e.total; };
    x.onload = () => {
      if (x.status < 300) { row.remove(); toast('Sent'); return sync().catch(fail); }
      let why = 'Could not send';
      try { why = JSON.parse(x.responseText).error; } catch {}
      stopped(why);
    };
    x.onerror = () => stopped('The PC did not answer');
    x.send(file);
  };
  const stopped = (why) => {
    label.textContent = `${file.name}: ${why}`;
    const retry = el('button', { type: 'button', textContent: 'Try again', onclick: () => { retry.remove(); label.textContent = `Sending ${file.name}`; go(); } });
    row.append(retry);
  };
  go();
}
$('attach').onclick = () => $('files').click();
$('files').onchange = () => { [...$('files').files].forEach(sendFile); $('files').value = ''; };
document.addEventListener('paste', (e) => {
  if (!me || !e.clipboardData.files.length) return;
  e.preventDefault();
  [...e.clipboardData.files].forEach(sendFile);
});
addEventListener('dragover', (e) => { if (me) { e.preventDefault(); $('compose').classList.add('drop'); } });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('compose').classList.remove('drop'); });
addEventListener('drop', (e) => {
  if (!me) return;
  $('compose').classList.remove('drop');
  if (e.dataTransfer.files.length) { e.preventDefault(); [...e.dataTransfer.files].forEach(sendFile); }
});

async function showDevices() {
  const list = await api('GET', '/api/devices');
  $('deviceList').replaceChildren(
    el('li', {}, el('span', { textContent: 'PC (keeps everything)' })),
    ...list.map((d) => {
      const row = el('li', {}, el('span', { textContent: `${d.name}: ${d.online ? 'open now' : `last seen ${timeText(d.seen)}`}` }));
      if (me.local) {
        row.append(el('button', { textContent: 'Remove', onclick: async () => {
          if (!await askRemove(d.name)) return;
          await api('DELETE', `/api/devices/${d.id}`).then(showDevices, fail);
        } }));
      }
      return row;
    }),
  );
}
async function askRemove(name) {
  $('askYes').textContent = 'Remove';
  const yes = await ask(`Remove ${name}? It stops syncing until you add it again.`);
  $('askYes').textContent = 'Delete';
  return yes;
}
let codeTimer;
$('devicesBtn').onclick = () => {
  $('pairCode').hidden = $('cloudCode').hidden = true;
  $('cloudError').textContent = '';
  showDevices().then(() => $('devicesDlg').showModal(), fail);
};
const lifeText = (expires) => {
  const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
  return s ? `Works once, for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'Expired. Press Add a device again.';
};
$('closeDevices').onclick = () => $('devicesDlg').close();
$('devicesDlg').onclose = () => clearInterval(codeTimer);
$('addDevice').onclick = async () => {
  try {
    let cloudError = '';
    const [c, far] = await Promise.all([
      api('POST', '/api/pair-code'),
      api('POST', '/api/cloud-code').catch((e) => {
        if (e.status !== 404) cloudError = e.message; // 404: the PC window still runs the older version
        return { on: false };
      }),
    ]);
    $('cloudError').textContent = cloudError;
    $('cloudCode').hidden = !far.on;
    $('wifiOnly').hidden = !far.on && !cloudError;
    if (far.on) {
      $('cloudQr').src = far.qr;
      $('cloudText').textContent = far.code;
    }
    $('qr').src = c.qr;
    $('address').textContent = c.address;
    $('bigCode').textContent = c.code;
    $('pairCode').hidden = false;
    clearInterval(codeTimer);
    const tick = () => {
      $('codeLife').textContent = lifeText(c.expires);
      if (far.on) $('cloudLife').textContent = lifeText(far.expires);
    };
    tick();
    codeTimer = setInterval(tick, 1000);
  } catch (e) { fail(e); }
};

// iPhones freeze the page in the background, so catch up when it comes back.
document.addEventListener('visibilitychange', () => { if (!document.hidden && me) start(); });
start();
