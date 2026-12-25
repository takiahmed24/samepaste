// For the app's tests: a local Worker plus the PC's cloud.json for it in the folder given as argument.
// Ends when its input closes, so a stopped test leaves nothing running.
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setup } from '../server/cloud.mjs';

const dataDir = path.resolve(process.argv[2]);
const root = fileURLToPath(new URL('../cloud/', import.meta.url));
const { createTestHarness } = await import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('wrangler')));
process.chdir(root);
const { signKey } = setup(dataDir, 'http://127.0.0.1:1');
const vars = process.env.MAX_TOTAL ? { MAX_TOTAL: Number(process.env.MAX_TOTAL) } : {};
const worker = createTestHarness({ root, workers: [{ configPath: './wrangler.jsonc', vars, secrets: { SIGN_KEY: signKey } }] });
const { url } = await worker.listen();
setup(dataDir, `http://localhost:${url.port}`);
console.log(`Cloud: http://localhost:${url.port}`);
process.stdin.resume();
process.stdin.on('end', async () => { await worker.close?.(); process.exit(0); });
