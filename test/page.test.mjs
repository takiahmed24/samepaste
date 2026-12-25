// The iPhone page in a real Chrome (own empty profile, no window) against the real Worker, with the PC switched off and on.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../server/server.mjs';
import { setup } from '../server/cloud.mjs';

const chromePath = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const skip = fs.existsSync(chromePath) ? false : 'Chrome is not on this computer';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';

test('the page keeps devices in step while the PC is off', { skip, timeout: 110_000 }, async (t) => {
  const cloudRoot = fileURLToPath(new URL('../cloud/', import.meta.url));
  const { createTestHarness } = await import(pathToFileURL(createRequire(path.join(cloudRoot, 'package.json')).resolve('wrangler')));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'samepaste-page-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  const { signKey } = setup(dataDir, 'http://127.0.0.1:1');
  const worker = createTestHarness({ root: cloudRoot, workers: [{ configPath: './wrangler.jsonc', secrets: { SIGN_KEY: signKey } }] });
  const workerPort = Number((await worker.listen()).url.port);

  // Everything goes through this pipe, so the test can cut the internet.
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
  const site = `http://localhost:${pipe.address().port}`;
  setup(dataDir, site);
  const boot = () => startServer({ port: 0, udpPort: 0, dataDir, cloudOptions: { retry: 200, log: () => {} } });
  let pc = await boot();
  const onPc = async (method, p, body) => {
    const res = await fetch(`http://localhost:${pc.port}/api/${p}`, { method, headers: { 'X-Client': 'app', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.ok(res.ok, `${method} ${p}: ${res.status}`);
    return res.headers.get('content-type')?.includes('json') ? res.json() : Buffer.from(await res.arrayBuffer());
  };

  const profile = path.join(dir, 'chrome');
  const chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
  let ws;
  t.after(async () => {
    await call('Browser.close').catch(() => {});
    await new Promise((r) => { if (chrome.exitCode !== null) r(); else { chrome.on('exit', r); setTimeout(() => { chrome.kill(); r(); }, 5000).unref(); } });
    await pc?.close();
    await worker.close();
    pipe.close();
    for (const x of socks) x.destroy();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const until = async (what, f, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const got = await f();
      if (got) return got;
      if (Date.now() > end) assert.fail(`waited too long for: ${what}`);
      await new Promise((r) => setTimeout(r, 60));
    }
  };
  const portFile = path.join(profile, 'DevToolsActivePort');
  const [port, wsPath] = await until('Chrome', () => fs.existsSync(portFile) && /^\d+\n\S+/.test(fs.readFileSync(portFile, 'utf8')) && fs.readFileSync(portFile, 'utf8').split('\n'));
  ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((r) => { ws.onopen = r; });
  let last = 0;
  const waiting = new Map();
  const problems = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); return m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.source === 'security') problems.push(m.params.entry.text);
  };
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      ws.send(JSON.stringify({ id: last, method, params, sessionId }));
    });
  }

  /** One device: its own cookies and storage. */
  async function device({ ua, home = false } = {}) {
    const { browserContextId } = await call('Target.createBrowserContext');
    const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const go = (method, params) => call(method, params, sessionId);
    await Promise.all(['Page', 'Runtime', 'Log', 'DOM'].map((d) => go(`${d}.enable`)));
    if (ua) await go('Emulation.setUserAgentOverride', { userAgent: ua });
    if (home) await go('Page.addScriptToEvaluateOnNewDocument', { source: 'Object.defineProperty(navigator, "standalone", { value: true })' });
    const run = async (code) => {
      const { result, exceptionDetails } = await go('Runtime.evaluate', { expression: `(async () => (${code}))()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    const click = (id) => run(`void document.getElementById('${id}').click()`);
    const shown = (id) => run(`!document.getElementById('${id}').hidden`).catch(() => false);
    return {
      run, click, shown,
      open: async (url) => { await go('Page.navigate', { url: 'about:blank' }); await go('Page.navigate', { url }); await until('the page', () => run("document.readyState === 'complete' && document.getElementById('status').textContent !== 'Opening'").catch(() => false)); },
      status: () => run("document.getElementById('status').textContent"),
      count: (text) => run(`[...document.querySelectorAll('#list .body')].filter((b) => b.textContent.startsWith(${JSON.stringify(text)})).length`),
      type: async (text) => { await run(`void (document.getElementById('text').value = ${JSON.stringify(text)})`); await click('sendBtn'); },
      files: async (list) => { const { root } = await go('DOM.getDocument'); const { nodeId } = await go('DOM.querySelector', { nodeId: root.nodeId, selector: '#files' }); await go('DOM.setFileInputFiles', { nodeId, files: list }); },
      shot: async (name) => { if (process.env.SHOTS) { await go('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), Buffer.from((await go('Page.captureScreenshot')).data, 'base64')); } },
    };
  }
  const join = async (d, name) => {
    const { link } = await onPc('POST', 'cloud-code', {});
    await d.open(link);
    if (await d.shown('homeView')) await d.click('stayHere');
    await d.run(`void (document.getElementById('deviceName').value = '${name}')`);
    await d.click('joinBtn');
    await until(`${name} in sync`, async () => await d.status() === 'On, in sync');
    assert.equal(await d.run('location.hash'), '', 'the code leaves the address');
  };

  // Which screen each kind of phone gets.
  const { link, code } = await onPc('POST', 'cloud-code', {});
  const safari = await device({ ua: IPHONE });
  await safari.open(link);
  assert.ok(await safari.shown('homeView'));
  assert.equal(await safari.run("document.getElementById('homeCode').textContent"), code);
  await safari.shot('safari');
  const android = await device({ ua: ANDROID });
  await android.open(link);
  assert.equal(await android.run("document.getElementById('openApp').getAttribute('href')"), `intent://join/${code.replaceAll(' ', '')}?at=${encodeURIComponent(site)}#Intent;scheme=samepaste;package=com.takiapps.samepaste;end`);
  await android.shot('android');

  const a = await device({ ua: IPHONE, home: true });
  await a.open(site);
  assert.ok(await a.shown('pairView'), 'the Home Screen app asks for the code');
  await a.run(`void Object.defineProperty(navigator.clipboard, 'readText', { value: async () => ${JSON.stringify(code)} })`);
  await a.click('pasteCode');
  await until('the pasted code', () => a.run(`document.getElementById('code').value === ${JSON.stringify(code)}`));
  await a.shot('pair');
  await a.click('joinBtn');
  await until('iPhone in sync', async () => await a.status() === 'On, in sync');
  const b = await device();
  await join(b, 'Laptop');

  await onPc('POST', 'items', { id: crypto.randomUUID(), text: 'from the PC', created: Date.now() });
  for (const d of [a, b]) await until('text from the PC', () => d.count('from the PC'));

  // The PC goes off. Text, a picture and a file of two parts still travel.
  await pc.close();
  pc = null;
  await a.type('PC is off, hello https://example.com');
  await until('text without the PC', () => b.count('PC is off, hello'));
  const photo = path.join(dir, 'photo.png');
  const big = path.join(dir, 'big.bin');
  fs.copyFileSync(fileURLToPath(new URL('../web/icon.png', import.meta.url)), photo);
  fs.writeFileSync(big, crypto.randomBytes(1_600_000));
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  await b.files([photo, big, path.join(dir, 'empty.txt')]);
  for (const name of ['photo.png', 'big.bin', 'empty.txt']) await until(name, () => a.count(name));
  await until('the picture is drawn', () => a.run("(document.querySelector('#list img')?.naturalWidth ?? 0) > 0"));

  // The Paste button, with a picture and with text.
  await a.run(`void Object.defineProperty(navigator.clipboard, 'read', { configurable: true, value: async () => [new ClipboardItem({ 'image/png': await (await fetch('/icon.png')).blob(), 'text/plain': new Blob(['alt text'], { type: 'text/plain' }) })] })`);
  await a.click('pasteBtn');
  await until('the pasted picture', () => b.count('Picture 20'));
  await a.run(`void Object.defineProperty(navigator.clipboard, 'read', { configurable: true, value: async () => [new ClipboardItem({ 'text/plain': new Blob(['pasted words'], { type: 'text/plain' }) })] })`);
  await a.click('pasteBtn');
  await until('the pasted text', () => b.count('pasted words'));
  assert.equal(await b.count('alt text'), 0);
  await until('everything sent', async () => await a.status() === 'On, in sync');
  await a.shot('list');

  // An item nobody can open does not stop the rest.
  await b.run(`await fetch('/api/items/${crypto.randomUUID()}', { method: 'PUT', headers: { 'X-Client': 'web', 'Content-Type': 'application/json' }, body: JSON.stringify({ meta: btoa('x'.repeat(60)), parts: 0 }) }).then((r) => r.status)`);
  await b.type('after the broken one');
  await until('the item after a broken one', () => a.count('after the broken one'));

  // No internet: the page opens from the device, keeps new text, and sends it once later.
  await until('the page is kept on the device', () => a.run("(await navigator.serviceWorker.getRegistration())?.active?.state === 'activated'"));
  await until('the files are kept on the device', () => a.run("[...document.querySelectorAll('#list li')].filter((li) => li.dataset.state === '|||have').length === 4"));
  lineCut = true;
  for (const s of socks) s.destroy();
  await a.open(site);
  assert.equal(await a.count('from the PC'), 1);
  await until('the picture without internet', () => a.run("(document.querySelector('#list img')?.naturalWidth ?? 0) > 0"));
  await a.type('written offline');
  await until('waiting', async () => /1 waiting/.test(await a.status()));
  await a.open(site);
  assert.equal(await a.count('written offline'), 1, 'still there after closing the page');
  await a.shot('offline');
  lineCut = false;
  await until('the waiting text', () => b.count('written offline'), 40_000);

  // A delete reaches the other device.
  await until('back in sync', async () => await b.status() === 'On, in sync', 40_000);
  await b.run("void [...document.querySelectorAll('#list li')].find((li) => li.textContent.includes('pasted words')).querySelectorAll('.acts button')[1].click()");
  await b.click('askYes');
  await until('the delete', async () => await a.count('pasted words') === 0, 40_000);

  // The PC comes back and has everything once, with the same bytes.
  pc = await boot();
  const all = await until('the PC to catch up', async () => { const { items } = await onPc('GET', 'sync?since=0'); return items.filter((i) => !i.deleted).length >= 8 && items.filter((i) => !i.deleted); });
  assert.deepEqual(all.map((i) => i.text ?? i.name.replace(/^Picture .*/, 'Picture')).sort(),
    ['PC is off, hello https://example.com', 'Picture', 'after the broken one', 'big.bin', 'empty.txt', 'from the PC', 'photo.png', 'written offline'].sort());
  assert.ok(fs.readFileSync(big).equals(await onPc('GET', `files/${all.find((i) => i.name === 'big.bin').id}`)));
  for (const d of [a, b]) assert.equal(await d.run("document.querySelectorAll('#list li').length"), 8);
  assert.equal(all.find((i) => i.text === 'written offline').platform, 'iphone');

  // Removed on the PC: the page forgets what it had.
  const gone = (await onPc('GET', 'devices')).find((d) => d.name === 'Laptop');
  await onPc('DELETE', `devices/${gone.id}`);
  await until('the removed page', () => b.shown('pairView'));
  assert.equal(await b.run("(await new Promise((r) => { const o = indexedDB.open('samepaste'); o.onsuccess = () => { const q = o.result.transaction(['items', 'info', 'files']); let n = 0; for (const s of ['items', 'info', 'files']) q.objectStore(s).count().onsuccess = (e) => { n += e.target.result; }; q.oncomplete = () => r(n); }; }))"), 0);
  assert.deepEqual(problems, []);
});
