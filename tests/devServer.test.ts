/** The dev server (npm run dev) must serve the frontend only, never data/ or the server's own files. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { prepareTestEnv, startTestServerFromApp, type TestServer } from './helpers.ts';

prepareTestEnv();
process.env['DISABLE_HMR'] = 'true';

const root = path.resolve(import.meta.dirname, '..');
const probeDir = path.join(root, 'data', `probe-${process.pid}`);
const SECRET = 'mergefalcon-private-probe';
let srv: TestServer;

/** Raw request: fetch() would tidy up paths such as /src/../data. */
function get(route: string): Promise<{ status: number; body: string; cors: string | undefined }> {
  return new Promise((resolve, reject) => {
    http
      .get(`${srv.base}/`, { path: route, headers: { Origin: 'http://localhost:9999' } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, cors: res.headers['access-control-allow-origin'] }));
      })
      .on('error', reject);
  });
}

before(async () => {
  fs.mkdirSync(probeDir, { recursive: true });
  for (const f of ['probe.db', 'Local State', 'probe.js', 'probe.json']) fs.writeFileSync(path.join(probeDir, f), f.endsWith('.json') ? JSON.stringify({ a: SECRET }) : `"${SECRET}"`);
  const { createApp } = await import('../server.ts');
  srv = await startTestServerFromApp(await createApp());
});
after(async () => {
  fs.rmSync(probeDir, { recursive: true, force: true });
  await srv.close();
  setImmediate(() => process.exit());
});

test('the app itself loads', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /<div id="root">/);
  for (const route of ['/src/main.tsx', '/src/index.css', '/favicon.svg', '/@vite/client']) {
    assert.equal((await get(route)).status, 200, route);
  }
});

test('private files are not served, however the address is written', async () => {
  const dir = path.relative(root, probeDir);
  for (const file of ['probe.db', 'Local%20State', 'probe.js', 'probe.json']) {
    for (const route of [
      `/${dir}/${file}`,
      `/${dir}/${file}?raw`,
      `/${dir}/${file}?import&raw`,
      `/${dir}/${file}?url&inline`,
      `/${dir.toUpperCase()}/${file}`,
      `/src/../${dir}/${file}`,
      `/src/%2e%2e/${dir}/${file}`,
      `/@fs${probeDir}/${file}`,
      `/@fs${probeDir}/${file}?raw`,
    ]) {
      const r = await get(route);
      assert.equal(r.body.includes(SECRET), false, `${route} (${r.status})`);
    }
  }
  assert.equal((await get('/server/appStore.ts')).body.includes('DatabaseSync'), false, 'server code');
});

test('other localhost pages may not read responses', async () => {
  assert.equal((await get('/src/main.tsx')).cors, undefined);
});
