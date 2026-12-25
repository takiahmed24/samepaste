import { MAX_FILE, PART, partCount } from './lock.js';

const clean = (v, max) => String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
export const cleanName = (v) => clean(v, 200).replace(/[\\/:*?"<>|]/g, '_') || 'file';
export const cleanMime = (v) => (/^[\w.+-]+\/[\w.+-]+$/.test(v ?? '') ? v.toLowerCase() : 'application/octet-stream');
export const textSize = (text) => new TextEncoder().encode(text).length;

/** Turns an opened cloud row into an item, or gives null when it is not something this page knows. */
export function toItem(row, m) {
  const base = {
    id: row.id,
    device: clean(m?.device, 40) || 'Device',
    platform: ['iphone', 'android', 'pc'].includes(m?.platform) ? m.platform : 'other',
    created: Number.isSafeInteger(m?.created) && m.created > 0 && m.created < 8.64e15 ? m.created : Date.now(),
  };
  if (m?.kind === 'text' && typeof m.text === 'string' && m.text.trim() && textSize(m.text) <= PART) return { ...base, kind: 'text', text: m.text };
  if (m?.kind === 'file' && Number.isSafeInteger(m.size) && m.size >= 0 && m.size <= MAX_FILE && (row.gone || row.parts === partCount(m.size))) {
    return { ...base, kind: 'file', name: cleanName(m.name), mime: cleanMime(m.mime), size: m.size };
  }
  return null;
}
