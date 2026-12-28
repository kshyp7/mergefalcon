/** Bugs that were found once and must stay fixed. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { prepareTestEnv, startTestServer, type TestServer } from './helpers.ts';

prepareTestEnv();
const root = path.resolve(import.meta.dirname, '..');
let srv: TestServer;
before(async () => {
  srv = await startTestServer();
});
after(() => srv.close());

test('branch names git accepts are accepted; unsafe ones are not', async () => {
  const { isValidBranchName } = await import('../server/githubProjectRoutes.ts');
  for (const b of ['main', 'feature/#12', 'fix+x', 'user@home', 'feature/ü', 'release-1.2_x']) assert.equal(isValidBranchName(b), true, b);
  for (const b of ['', '-x', '--force', '/a', 'a/', 'a//b', 'a..b', 'a@{1}', '@', 'a.lock', 'a.lock/b', '.a', 'a/.b', 'a.', 'a b', 'a:b', 'a~1', 'a^', 'a?', 'a*', 'a[b', 'a\\b', 'a;b', 'a$(b)', 'a`b`', 'a"b', "a'b", 'a\nb', 'x'.repeat(201)]) {
    assert.equal(isValidBranchName(b), false, JSON.stringify(b));
  }
});

test('the page works on any port, and other sites are still refused', async () => {
  process.env['APP_URL'] = 'http://localhost:3000';
  const port = new URL(srv.base).port;
  const create = (origin: string, headers?: Record<string, string>) => srv.call('POST', '/api/projects', { body: { name: 'P' }, origin, headers });
  assert.equal((await create(`http://127.0.0.1:${port}`)).status, 201);
  for (const origin of ['http://evil.example', `http://evil.example:${port}`, 'http://127.0.0.1:1', `https://127.0.0.1:${port}`, 'null']) {
    assert.equal((await create(origin)).status, 403, origin);
  }
  const { isAllowedRequestOrigin } = await import('../server/localGuard.ts');
  assert.equal(isAllowedRequestOrigin('http://evil.example', 'evil.example'), false, 'a re-pointed domain is not the app');
});

test('a malformed request gets JSON without file paths', async () => {
  process.env['APP_URL'] = srv.origin;
  const res = await fetch(`${srv.base}/api/projects`, { method: 'POST', headers: { Origin: srv.origin, 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type') ?? '', /json/);
  assert.equal((await res.text()).includes(root), false);
});

test('a second copy on the same port stops with a clear message', async () => {
  const port = new URL(srv.base).port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], { cwd: root, env: { ...process.env, PORT: port, HOST: '127.0.0.1' } });
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 1);
  assert.match(err, new RegExp(`Port ${port} is already in use`));
  assert.doesNotMatch(err, /^\s+at /m);
});
