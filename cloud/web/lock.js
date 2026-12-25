// Locks and opens items on this device. Must match server/cloud.mjs and test/vectors.json.
export const PART = 1024 * 1024;
export const MAX_FILE = 25 * PART;
const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export const metaAad = (id) => `sp1|meta|${id}`;
export const partAad = (id, n, count) => `sp1|part|${id}|${n}|${count}`;
export const partCount = (size) => Math.ceil(size / PART);

export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
export const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** Imported as not extractable: page code can use the key but never read it back. */
export const importKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function seal(key, aad, plain, nonce = crypto.getRandomValues(new Uint8Array(12))) {
  const locked = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: enc.encode(aad) }, key, plain);
  const out = new Uint8Array(12 + locked.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(locked), 12);
  return out;
}

export async function open(key, aad, data) {
  const opts = { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: enc.encode(aad) };
  return new Uint8Array(await crypto.subtle.decrypt(opts, key, data.subarray(12)));
}

export const sealMeta = async (key, id, meta, nonce) => toB64(await seal(key, metaAad(id), enc.encode(JSON.stringify(meta)), nonce));
export const openMeta = async (key, id, text) => JSON.parse(dec.decode(await open(key, metaAad(id), fromB64(text))));

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Takes the code or the whole link. Gives the clean 26 characters, or null. */
export function cleanCode(text) {
  const code = String(text).trim().split('#').pop().replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z2-7]{26}$/.test(code) ? code : null;
}

export function codeToSecret(code) {
  const out = new Uint8Array(16);
  let bits = 0, value = 0, at = 0;
  for (const c of code) {
    value = ((value << 5) | LETTERS.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8 && at < 16) { bits -= 8; out[at++] = value >> bits; }
  }
  return out;
}

export async function openInvite(secret) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const derive = async (info, size) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) }, base, size * 8));
  const pid = toB64(await derive('sp1 pid', 16)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  return { pid, boxKey: await derive('sp1 box', 32) };
}

/** Gives the space key as raw bytes. Import it and drop the bytes. */
export const openBox = async (boxKey, pid, box) => open(await importKey(boxKey), `sp1|box|${pid}`, fromB64(box));
