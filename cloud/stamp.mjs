// Writes a new version into web/sw.js when a page file changed, so devices fetch the new page.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const web = new URL('./web/', import.meta.url);
export function version() {
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(web).sort()) {
    const data = fs.readFileSync(new URL(name, web));
    hash.update(name).update(name === 'sw.js' ? data.toString().replace(/^const VERSION = .*$/m, '') : data);
  }
  return hash.digest('hex').slice(0, 12);
}
export const stamped = () => /^const VERSION = '(.*)';$/m.exec(fs.readFileSync(new URL('sw.js', web), 'utf8'))?.[1];
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const sw = new URL('sw.js', web);
  fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(/^const VERSION = .*$/m, `const VERSION = '${version()}';`));
  console.log(version());
}
