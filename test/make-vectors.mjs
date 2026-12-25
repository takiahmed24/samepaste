// Writes test/vectors.json: fixed examples that Node, the web page and the Android app must all match.
import fs from 'node:fs';
import { seal, metaAad, partAad, codeOf, inviteKeys } from '../server/cloud.mjs';

const bytes = (n, from) => Buffer.from(Array.from({ length: n }, (_, i) => (from + i) % 256));
const id = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const spaceKey = bytes(32, 1), nonce = bytes(12, 200), secret = bytes(16, 77), part = bytes(40, 9);
const json = JSON.stringify({ kind: 'text', text: 'Hi "you" \u00e9 \u20ac \ud83d\ude00\nline 2', name: null, mime: null, size: null, device: 'Pixel', platform: 'android', created: 1766500000000 });
const { pid, boxKey } = inviteKeys(secret);
fs.writeFileSync(new URL('vectors.json', import.meta.url), `${JSON.stringify({
  spaceKey: spaceKey.toString('hex'), id, nonce: nonce.toString('hex'),
  meta: { json, aad: metaAad(id), sealed: seal(spaceKey, metaAad(id), json, nonce).toString('base64') },
  part: { n: 1, count: 3, plain: part.toString('hex'), aad: partAad(id, 1, 3), sealed: seal(spaceKey, partAad(id, 1, 3), part, nonce).toString('hex') },
  invite: { secret: secret.toString('hex'), code: codeOf(secret), pid, boxKey: boxKey.toString('hex'), aad: `sp1|box|${pid}`, box: seal(boxKey, `sp1|box|${pid}`, spaceKey, nonce).toString('base64') },
}, null, 2)}\n`);
