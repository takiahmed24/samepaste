import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as lock from '../web/lock.js';
import { toItem } from '../web/check.js';
import { stamped, version } from '../stamp.mjs';

const v = JSON.parse(fs.readFileSync(new URL('../../test/vectors.json', import.meta.url), 'utf8'));
const hex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const toHex = (b) => Buffer.from(b).toString('hex');
const web = new URL('../web/', import.meta.url);
const key = await lock.importKey(hex(v.spaceKey));

test('text is locked and opened exactly as on the PC', async () => {
  assert.equal(lock.metaAad(v.id), v.meta.aad);
  assert.equal(await lock.sealMeta(key, v.id, JSON.parse(v.meta.json), hex(v.nonce)), v.meta.sealed);
  assert.deepEqual(await lock.openMeta(key, v.id, v.meta.sealed), JSON.parse(v.meta.json));
  await assert.rejects(lock.openMeta(key, crypto.randomUUID(), v.meta.sealed)); // moved to another item
});

test('file parts are locked and opened exactly as on the PC', async () => {
  const { n, count, plain, aad, sealed } = v.part;
  assert.equal(lock.partAad(v.id, n, count), aad);
  assert.equal(toHex(await lock.seal(key, aad, hex(plain), hex(v.nonce))), sealed);
  assert.equal(toHex(await lock.open(key, aad, hex(sealed))), plain);
  await assert.rejects(lock.open(key, lock.partAad(v.id, 0, count), hex(sealed))); // moved to another place
  assert.deepEqual([0, 1, lock.PART, lock.PART + 1].map(lock.partCount), [0, 1, 1, 2]);
});

test('the pairing code gives the same key as on the PC', async () => {
  const { secret, code, pid, boxKey, box } = v.invite;
  for (const typed of [code, code.toLowerCase(), ` ${code.match(/.{1,4}/g).join(' ')}\n`, `https://samepaste.example/#${code}`]) assert.equal(lock.cleanCode(typed), code);
  for (const wrong of ['', code.slice(1), `${code}A`, `${code.slice(1)}1`, 'https://samepaste.example/']) assert.equal(lock.cleanCode(wrong), null);
  assert.equal(toHex(lock.codeToSecret(code)), secret);
  const got = await lock.openInvite(lock.codeToSecret(code));
  assert.equal(got.pid, pid);
  assert.equal(toHex(got.boxKey), boxKey);
  assert.equal(toHex(await lock.openBox(got.boxKey, pid, box)), v.spaceKey);
});

test('the key cannot be read back out of the browser', async () => {
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', key));
});

test('odd items are cleaned or skipped', () => {
  const row = { id: v.id, parts: 1 };
  assert.equal(toItem(row, null), null);
  assert.equal(toItem(row, { kind: 'text', text: '  ' }), null);
  assert.equal(toItem(row, { kind: 'text', text: 5 }), null);
  assert.equal(toItem(row, { kind: 'file', size: lock.PART + 1 }), null); // needs 2 parts
  assert.equal(toItem(row, { kind: 'file', size: -1 }), null);
  const it = toItem(row, { kind: 'file', size: 10, name: '../a\\b\u0000.html', mime: 'text/html; x', platform: 'x', created: 'y' });
  assert.equal(it.name, '.._a_b.html');
  assert.equal(it.mime, 'application/octet-stream');
  assert.equal(it.platform, 'other');
  assert.ok(it.created > 0);
  assert.equal(toItem({ id: v.id, parts: 0 }, { kind: 'file', size: 0 }).size, 0);
});

test('the page has its version, all its files offline, strict headers and no secrets', () => {
  assert.equal(stamped(), version(), 'run: npm run stamp');
  const sw = fs.readFileSync(new URL('sw.js', web), 'utf8');
  for (const name of fs.readdirSync(web)) {
    if (!['sw.js', '_headers', 'index.html'].includes(name)) assert.ok(sw.includes(`'/${name}'`), `${name} is missing in sw.js`);
  }
  const headers = fs.readFileSync(new URL('_headers', web), 'utf8');
  assert.match(headers, /default-src 'none'; script-src 'self';/);
  assert.doesNotMatch(headers, /unsafe|\*\.|https:/);
  const html = fs.readFileSync(new URL('index.html', web), 'utf8');
  assert.doesNotMatch(html, /<script(?! src="\/)|\son\w+=|style=/); // nothing inline, the headers block it
  const code = fs.readdirSync(web).filter((n) => n.endsWith('.js')).map((n) => fs.readFileSync(new URL(n, web), 'utf8')).join('\n');
  assert.doesNotMatch(code, /SIGN_KEY|signKey|innerHTML|\beval\(/);
});
