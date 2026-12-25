// Prints the newest items: node server/read.mjs [count]
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const data = process.env.SAMEPASTE_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const db = new DatabaseSync(path.join(data, 'samepaste.db'), { readOnly: true });
const count = Math.max(1, Number(process.argv[2]) || 20);
for (const r of db.prepare('SELECT * FROM items WHERE deleted = 0 ORDER BY created DESC LIMIT ?').all(count)) {
  console.log(`--- ${new Date(r.created).toLocaleString()} from ${r.device}`);
  console.log(r.kind === 'text' ? r.text : `[file] ${r.name} (${r.mime}, ${r.size} bytes)\n${path.join(data, 'files', r.id)}`);
}
