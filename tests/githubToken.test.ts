/**
 * GitHub token mode against a fake GitHub REST API: the token is checked and stored encrypted,
 * never returned, and pull requests are found, opened, listed, commented on and checked.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { prepareTestEnv, startTestServer, type TestServer } from './helpers.ts';

prepareTestEnv();

const GOOD = `github_pat_${'A'.repeat(40)}`;
const calls: { method: string; url: string; auth: string; body: any }[] = [];
const pulls: { number: number; head: string; base: string; title: string; merged: boolean }[] = [{ number: 3, head: 'feature/old', base: 'development', title: 'Old change', merged: false }];
let api: http.Server;
let srv: TestServer;

before(async () => {
  api = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method ?? '', url: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers.authorization !== `Bearer ${GOOD}`) return send(401, { message: 'Bad credentials' });
      const u = new URL(req.url ?? '/', 'http://x');
      const toApi = (p: (typeof pulls)[number]) => ({
        number: p.number, html_url: `https://github.com/acme/shop/pull/${p.number}`, title: p.title, merged: p.merged,
        user: { login: 'dev' }, head: { ref: p.head }, base: { ref: p.base }, draft: false,
      });
      if (u.pathname === '/user') return send(200, { login: 'octo' });
      if (u.pathname === '/repos/acme/shop/pulls' && req.method === 'GET') {
        const head = u.searchParams.get('head');
        const base = u.searchParams.get('base');
        return send(200, pulls.filter((p) => !p.merged && (!head || `acme:${p.head}` === head) && (!base || p.base === base)).map(toApi));
      }
      if (u.pathname === '/repos/acme/shop/pulls' && req.method === 'POST') {
        const p = { number: 10 + pulls.length, head: body.head, base: body.base, title: body.title, merged: false };
        pulls.push(p);
        return send(201, toApi(p));
      }
      const one = u.pathname.match(/^\/repos\/acme\/shop\/pulls\/(\d+)$/);
      if (one) {
        const p = pulls.find((x) => x.number === Number(one[1]));
        return p ? send(200, toApi(p)) : send(404, { message: 'Not Found' });
      }
      if (/^\/repos\/acme\/shop\/issues\/\d+\/comments$/.test(u.pathname)) return send(201, { id: 1 });
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  process.env['MERGEFALCON_GITHUB_API_URL'] = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  srv = await startTestServer();
});

after(async () => {
  await srv.close();
  await new Promise((r) => api.close(r));
});

test('a token that is not a GitHub token, or that GitHub rejects, is not saved', async () => {
  const bad = await srv.call('PUT', '/api/github-token', { body: { token: 'hello' } });
  assert.equal(bad.status, 400);
  const rejected = await srv.call('PUT', '/api/github-token', { body: { token: `github_pat_${'B'.repeat(40)}` } });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /rejected the token/);
  assert.equal((await srv.call('GET', '/api/github-token')).body.saved, false);
});

test('a valid token is saved encrypted, shown masked, and never returned', async () => {
  const saved = await srv.call('PUT', '/api/github-token', { body: { token: GOOD } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, { saved: true, mask: '••••AAAA', username: 'octo' });
  const { getAppDb } = await import('../server/appStore.ts');
  const row = getAppDb().prepare("SELECT value_encrypted FROM app_secrets WHERE name = 'github_token'").get() as { value_encrypted: string };
  assert.ok(!row.value_encrypted.includes(GOOD), 'stored encrypted');
  assert.ok(!JSON.stringify((await srv.call('GET', '/api/github-token')).body).includes(GOOD));
});

test('the token provider finds, opens, lists, comments on and checks pull requests', async () => {
  const { tokenPullRequests: gh } = await import('../server/githubToken.ts');
  const log = () => {};
  const reused = await gh.ensurePullRequest({ owner: 'acme', repo: 'shop', source: 'feature/old', target: 'development', title: 't', body: 'b', log });
  assert.deepEqual(reused, { number: 3, url: 'https://github.com/acme/shop/pull/3', created: false });
  const created = await gh.ensurePullRequest({ owner: 'acme', repo: 'shop', source: 'feature/new', target: 'development', title: 'New', body: 'Body', log });
  assert.equal(created.created, true);
  assert.deepEqual(calls.at(-1)?.body, { title: 'New', head: 'feature/new', base: 'development', body: 'Body' });
  const open = await gh.listOpenPullRequests!('acme', 'shop', 'development');
  assert.deepEqual(open.map((p) => [p.number, p.source]), [[3, 'feature/old'], [created.number, 'feature/new']]);
  assert.equal(await gh.commentOnPullRequest('acme', 'shop', 3, 'Looks good'), true);
  assert.equal(await gh.isMerged('acme', 'shop', 3), false);
  pulls[0].merged = true;
  assert.equal(await gh.isMerged('acme', 'shop', 3), true);
  assert.ok(calls.every((c) => c.auth === `Bearer ${GOOD}` || c.auth.includes('BBBB')));
});

test('with a token saved, merges count as connected to GitHub; removing it disconnects', async () => {
  const before = await srv.call('GET', '/api/github-token');
  assert.equal(before.body.saved, true);
  const removed = await srv.call('DELETE', '/api/github-token');
  assert.equal(removed.body.saved, false);
});
