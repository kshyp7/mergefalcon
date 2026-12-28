/**
 * MergeFalcon runs on one machine with no sign-in. These tests check what still protects it:
 * the local guard (Host and Origin checks).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareTestEnv, startTestServer, type TestServer } from './helpers.ts';

prepareTestEnv();

let srv: TestServer;

before(async () => {
  srv = await startTestServer();
});
after(async () => {
  await srv.close();
});

test('the app works with no sign-in (single local user)', async () => {
  for (const route of ['/api/health', '/api/projects']) {
    assert.equal((await srv.call('GET', route)).status, 200, route);
  }
  const created = await srv.call('POST', '/api/projects', { body: { name: 'Local project' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
});

test('removed features are gone from the API', async () => {
  for (const [method, route] of [
    ['GET', '/api/ai-settings'],
    ['GET', '/api/auth/status'],
    ['GET', '/api/github/repos'],
    ['POST', '/api/ai/resolve-conflict'],
    ['POST', '/api/projects/x/reviews'],
    ['POST', '/api/projects/x/cleanup-branches'],
    ['GET', '/api/projects/x/repositories'],
  ]) {
    const res = await srv.call(method, route, { body: method === 'POST' ? {} : undefined });
    assert.equal(res.status, 404, `${method} ${route}`);
    assert.equal(res.body?.error, 'Not found.', `${method} ${route} answers JSON, not an HTML page`);
  }
});

test('other websites cannot drive the app: a forged or missing Origin is refused', async () => {
  const body = { name: 'x' };
  const forged = await srv.call('POST', '/api/projects', { origin: 'https://evil.example', body });
  assert.equal(forged.status, 403);
  const missing = await srv.call('POST', '/api/projects', { origin: null, body });
  assert.equal(missing.status, 403);
  // Opening the app at 127.0.0.1 instead of localhost still works.
  const viaIp = await srv.call('POST', '/api/projects', { origin: srv.origin.replace('localhost', '127.0.0.1'), body });
  assert.equal(viaIp.status, 201, JSON.stringify(viaIp.body));
  const otherPort = await srv.call('POST', '/api/projects', { origin: 'http://localhost:1', body });
  assert.equal(otherPort.status, 403, 'another local port (another app) is still refused');
  // Upper-case paths get the same Origin check and never reach a handler.
  const upper = await srv.call('POST', '/API/projects', { origin: 'https://evil.example', body });
  assert.equal(upper.status, 403);
  assert.notEqual((await srv.call('GET', '/API/projects')).status, 200);
});

test('re-review N1: a foreign Host header (DNS rebinding) is refused', async () => {
  const http = await import('node:http');
  const url = new URL(srv.base);
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, path: '/api/health', headers: { Host: `evil.example:${url.port}` } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 421);
});
