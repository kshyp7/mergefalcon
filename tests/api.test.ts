/**
 * MergeFalcon runs on one machine with no sign-in. These tests check what still protects it:
 * the local guard (Host + Origin checks), SSRF limits on AI hosts, and key handling.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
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
  for (const route of ['/api/health', '/api/projects', '/api/ai-settings']) {
    assert.equal((await srv.call('GET', route)).status, 200, route);
  }
  const created = await srv.call('POST', '/api/projects', { body: { name: 'Local project', path: os.tmpdir() } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
});

test('removed features are gone from the API', async () => {
  for (const [method, route] of [
    ['GET', '/api/playbooks'],
    ['GET', '/api/runbooks'],
    ['GET', '/api/auth/status'],
    ['GET', '/api/auth/github/url'],
    ['GET', '/api/github/repos'],
    ['POST', '/api/github/pipeline/run'],
    ['POST', '/api/ai/resolve-conflict'],
    ['POST', '/api/ai/handoff'],
    ['POST', '/api/ai/sql-review'],
    ['POST', '/api/ai/release-notes'],
    ['GET', '/api/db/status'],
    ['POST', '/api/db/execute'],
  ]) {
    const res = await srv.call(method, route, { body: method === 'POST' ? {} : undefined });
    assert.equal(res.status, 404, `${method} ${route}`);
    assert.equal(res.body?.error, 'Not found.', `${method} ${route} answers JSON, not an HTML page`);
  }
});

test('other websites cannot drive the app: a forged or missing Origin is refused', async () => {
  const body = { name: 'x', path: os.tmpdir() };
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

test('regression: the stored AI key cannot be redirected to a new base URL', async () => {
  process.env['AI_ALLOWED_PRIVATE_HOSTS'] = '';
  const created = await srv.call('POST', '/api/ai-settings', {
    body: { provider: 'openai', label: 'Prod', model: 'gpt-x', apiKey: 'sk-test-secret-value-123456' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.provider?.id ?? created.body.providers?.[0]?.id ?? created.body.id;
  assert.ok(id, JSON.stringify(created.body));
  const hijack = await srv.call('PUT', `/api/ai-settings/${id}`, {
    body: { provider: 'openai_compatible', label: 'Prod', model: 'gpt-x', baseUrl: 'https://203.0.113.10/v1', isActive: true },
  });
  assert.equal(hijack.status, 400);
  assert.match(hijack.body.error, /Re-enter the API key/);
  // Renaming without touching provider/base URL still works without re-entering the key.
  const rename = await srv.call('PUT', `/api/ai-settings/${id}`, {
    body: { provider: 'openai', label: 'Renamed', model: 'gpt-x', isActive: true },
  });
  assert.equal(rename.status, 200, JSON.stringify(rename.body));
  // The key itself never comes back.
  const list = await srv.call('GET', '/api/ai-settings');
  assert.ok(!JSON.stringify(list.body).includes('sk-test-secret-value-123456'));
});

test('regression: AI base URLs pointing at metadata or private hosts are refused', async () => {
  for (const baseUrl of ['http://169.254.169.254/v1', 'http://[fd00:ec2::254]/v1', 'http://127.0.0.1:11434/v1', 'http://user:pass@api.example/v1']) {
    const res = await srv.call('POST', '/api/ai-settings', {
        body: { provider: 'openai_compatible', model: 'm', apiKey: 'k-123', baseUrl },
    });
    assert.equal(res.status, 400, `${baseUrl}: ${JSON.stringify(res.body)}`);
  }
  process.env['AI_ALLOWED_PRIVATE_HOSTS'] = '127.0.0.1';
  const local = await srv.call('POST', '/api/ai-settings', {
    body: { provider: 'openai_compatible', model: 'm', apiKey: 'k-123', baseUrl: 'http://127.0.0.1:11434/v1', isActive: false },
  });
  assert.equal(local.status, 201, JSON.stringify(local.body));
  delete process.env['AI_ALLOWED_PRIVATE_HOSTS'];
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
