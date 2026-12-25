// Makes dist/samepaste-<version>-windows.zip: the PC side with its own Node, ready to double-click.
// Run it on Windows: npm run windows
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// To take a newer Node, copy the line for win-x64.zip from https://nodejs.org/dist/<version>/SHASUMS256.txt
const NODE = 'v24.24.0';
const NODE_SHA256 = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const dist = path.join(root, 'dist');
const work = path.join(dist, 'windows');
const app = path.join(work, 'Samepaste');
const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe'); // reads and writes zip files
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(path.join(app, 'node'), { recursive: true });

const name = `node-${NODE}-win-x64`;
const res = await fetch(`https://nodejs.org/dist/${NODE}/${name}.zip`);
if (!res.ok) throw new Error(`Node download: ${res.status}`);
const zip = Buffer.from(await res.arrayBuffer());
if (crypto.createHash('sha256').update(zip).digest('hex') !== NODE_SHA256) throw new Error('Node download: wrong checksum');
fs.writeFileSync(path.join(work, 'node.zip'), zip);
execFileSync(tar, ['-xf', 'node.zip', `${name}/node.exe`, `${name}/LICENSE`], { cwd: work });
for (const f of ['node.exe', 'LICENSE']) fs.renameSync(path.join(work, name, f), path.join(app, 'node', f));

for (const f of ['server', 'web', 'package.json', 'package-lock.json']) fs.cpSync(path.join(root, f), path.join(app, f), { recursive: true });
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(app, 'LICENSE.txt'));
for (const f of ['Samepaste.bat', 'Start with Windows.bat', 'Read me.txt']) {
  const text = fs.readFileSync(path.join(here, f), 'utf8').replace(/\r?\n/g, '\r\n'); // cmd needs Windows line ends
  fs.writeFileSync(path.join(app, f), text);
}
execFileSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: app, shell: true, stdio: 'inherit' });

const out = path.join(dist, `samepaste-${version}-windows.zip`);
fs.rmSync(out, { force: true });
execFileSync(tar, ['-a', '-cf', out, 'Samepaste'], { cwd: work });
fs.rmSync(work, { recursive: true });
console.log(`${out}  ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
