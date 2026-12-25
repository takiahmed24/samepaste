// For looking at the pages by hand: a PC server on 4790 with a local Worker and an empty temporary data folder.
// Never uses the real data/ folder. Stop it with Ctrl+C.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../server/server.mjs';
import { setup } from '../server/cloud.mjs';

const root = fileURLToPath(new URL('../cloud/', import.meta.url));
const { createTestHarness } = await import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('wrangler')));
process.chdir(root); // the Worker cannot start from D:\
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samepaste-try-'));
const { signKey } = setup(dataDir, 'http://127.0.0.1:1');
const worker = createTestHarness({ root, workers: [{ configPath: './wrangler.jsonc', secrets: { SIGN_KEY: signKey } }] });
const { url } = await worker.listen();
setup(dataDir, `http://localhost:${url.port}`);
const { port } = await startServer({ port: 4790, udpPort: 0, dataDir });
console.log(`PC page: http://localhost:${port}\nCloud: http://localhost:${url.port}\nData: ${dataDir}`);
