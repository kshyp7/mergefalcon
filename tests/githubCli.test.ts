/**
 * GitHub through the GitHub CLI, with a stand-in gh and a fake GitHub on this machine: setting gh up,
 * signing in with a code, signing out, and the pull request calls. The real gh is never started.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { FAKE_GH, prepareTestEnv, startTestServer, type TestServer } from './helpers.ts';

const dataDir = prepareTestEnv();
const home = process.env['FAKE_GH_HOME']!;
const posts: { url: string; body: any }[] = [];
const pulls: { number: number; head: string; base: string; title: string; merged: boolean }[] = [{ number: 3, head: 'feature/old', base: 'development', title: 'Old change', merged: false }];
let archive = Buffer.alloc(0);
let digest = '';
let github: http.Server;
let base = '';
let srv: TestServer;

const set = (name: string, value: string | null) => (value === null ? fs.rmSync(path.join(home, name), { force: true }) : fs.writeFileSync(path.join(home, name), value));
const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; tokenInEnv: boolean });
const status = async () => (await srv.call('GET', '/api/github-login')).body;

async function until(ok: (s: any) => boolean) {
  for (let i = 0; i < 200; i++) {
    const s = await status();
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${JSON.stringify(await status())}`);
}

before(async () => {
  github = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const send = (code: number, data: unknown) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const u = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST') posts.push({ url: u.pathname, body });
      if (u.pathname === '/release') {
        const os = { darwin: 'macOS', linux: 'linux', win32: 'windows' }[process.platform as string];
        const name = `gh_9.9.9_${os}_${process.arch === 'x64' ? 'amd64' : 'arm64'}.${os === 'linux' ? 'tar.gz' : 'zip'}`;
        return send(200, { tag_name: 'v9.9.9', assets: [{ name: 'gh_9.9.9_checksums.txt' }, { name, digest, browser_download_url: `${base}/archive` }] });
      }
      if (u.pathname === '/archive') return res.end(archive);
      const toApi = (p: (typeof pulls)[number]) => ({
        number: p.number, html_url: `https://github.com/acme/shop/pull/${p.number}`, title: p.title, merged: p.merged,
        user: { login: 'dev' }, head: { ref: p.head }, base: { ref: p.base }, draft: false,
      });
      if (u.pathname === '/repos/acme/shop/pulls' && req.method === 'GET') {
        const [head, target] = [u.searchParams.get('head'), u.searchParams.get('base')];
        return send(200, pulls.filter((p) => !p.merged && (!head || `acme:${p.head}` === head) && (!target || p.base === target)).map(toApi));
      }
      if (u.pathname === '/repos/acme/shop/pulls') {
        if (body.head === 'empty') return send(422, { message: 'Validation Failed', errors: [{ message: 'No commits between development and empty' }] });
        const p = { number: 10 + pulls.length, head: body.head, base: body.base, title: body.title, merged: false };
        pulls.push(p);
        return send(201, toApi(p));
      }
      const one = pulls.find((p) => u.pathname === `/repos/acme/shop/pulls/${p.number}`);
      if (one) return send(200, toApi(one));
      if (u.pathname === '/user/repos') {
        const page = Number(u.searchParams.get('page'));
        return send(200, Array.from({ length: page === 1 ? 100 : 1 }, (_, i) => ({ full_name: `acme/r${page}-${i}`, permissions: { push: i === 0 } })));
      }
      if (u.pathname === '/repos/acme/squash') return send(200, { full_name: 'acme/squash', permissions: { push: true }, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: false });
      if (u.pathname === '/repos/acme/shop/compare/development...feature%2Fnew') return send(200, { ahead_by: 1, commits: [{ commit: { message: 'Title\n\nbody' } }], files: [{ filename: 'a.js' }] });
      if (u.pathname === '/repos/acme/shop/pulls/77') return send(200, { ...toApi(pulls[0]), number: 77, state: 'open', mergeable: false, mergeable_state: 'dirty', head: { ref: 'x', sha: 'abc' } });
      if (u.pathname === '/graphql' && body.query.includes('pullRequests(')) {
        const second = body.variables.after === 'next';
        return send(200, { data: { repository: { pullRequests: { nodes: second ? [{ number: 9, mergeable: 'CONFLICTING' }, { number: 10, mergeable: 'UNKNOWN' }] : [{ number: 1, mergeable: 'CONFLICTING' }, { number: 2, mergeable: 'MERGEABLE' }], pageInfo: { hasNextPage: !second, endCursor: second ? null : 'next' } } } } });
      }
      if (u.pathname === '/graphql') return send(200, { data: { repository: { pullRequest: { reviewDecision: 'REVIEW_REQUIRED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } } } } });
      if (u.pathname === '/repos/acme/shop/pulls/77/merge') return body.sha === 'abc' ? send(200, { merged: true, sha: 'def' }) : send(409, { message: 'Head branch was modified' });
      if (u.pathname.startsWith('/repos/acme/expired')) return send(401, { message: 'Bad credentials' });
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  process.env['FAKE_GITHUB_API'] = base;
  process.env['MERGEFALCON_GH_RELEASE_URL'] = `${base}/release`;
  srv = await startTestServer();
});
after(async () => {
  await srv.close();
  github.close();
});
beforeEach(() => {
  set('answer', null);
  set('offline', null);
});

/** The layout of a real release: gh_<version>_<os>_<arch>/bin/gh, as a zip (macOS, Windows) or tar.gz (Linux). */
function makeRelease() {
  const dir = path.join(home, 'release');
  fs.mkdirSync(path.join(dir, 'gh_9.9.9_test/bin'), { recursive: true });
  fs.copyFileSync(FAKE_GH, path.join(dir, 'gh_9.9.9_test/bin/gh'));
  const file = path.join(home, process.platform === 'linux' ? 'a.tar.gz' : 'a.zip');
  execFileSync('tar', ['-a', '-cf', file, '-C', dir, 'gh_9.9.9_test']);
  archive = fs.readFileSync(file);
  digest = `sha256:${crypto.createHash('sha256').update(archive).digest('hex')}`;
}

test('gh missing: a download that does not match its checksum is never used', async () => {
  process.env['MERGEFALCON_GH_PATH'] = path.join(home, 'not-here');
  makeRelease();
  digest = `sha256:${'0'.repeat(64)}`;
  assert.deepEqual([(await status()).state, (await status()).installed], ['signed_out', false]);
  assert.equal((await srv.call('POST', '/api/github-login')).body.state, 'installing');
  const s = await until((x) => x.state === 'signed_out');
  assert.match(s.error, /does not match its checksum/);
  assert.deepEqual(fs.readdirSync(dataDir).filter((f) => f.startsWith('gh')), [], 'nothing is left behind');
  assert.equal(fs.existsSync(path.join(home, 'calls')), false, 'nothing was started');
});

test('gh missing: signing in downloads it, then shows the code; approving it signs in', async () => {
  makeRelease();
  await srv.call('POST', '/api/github-login');
  const waiting = await until((x) => x.code);
  assert.deepEqual([waiting.state, waiting.code, waiting.verifyUrl, waiting.installed], ['waiting_for_login', 'AB12-CD34', 'https://github.com/login/device', true]);
  assert.ok(fs.existsSync(path.join(dataDir, 'gh/bin/gh')));
  set('answer', 'approve');
  assert.equal((await until((x) => x.state === 'signed_in')).username, 'octo');
  assert.deepEqual((await srv.call('GET', '/api/github-status')).body, { connected: true, username: 'octo' });
});

test('signing out signs gh out', async () => {
  process.env['MERGEFALCON_GH_PATH'] = FAKE_GH;
  assert.equal((await srv.call('POST', '/api/github-logout')).body.state, 'signed_out');
  assert.ok(calls().some((c) => c.args.join(' ') === 'auth logout --hostname github.com --user octo'));
  assert.equal((await srv.call('GET', '/api/github-status')).body.connected, false);
});

test('a refused code is explained, and a cancelled sign-in stops', async () => {
  await srv.call('POST', '/api/github-login');
  await until((x) => x.code);
  set('answer', 'deny');
  assert.match((await until((x) => x.state === 'signed_out')).error, /denied the request/);
  set('answer', null);
  await srv.call('POST', '/api/github-login');
  await until((x) => x.code);
  const cancelled = (await srv.call('POST', '/api/github-login/cancel')).body;
  assert.deepEqual([cancelled.state, cancelled.error, cancelled.code], ['signed_out', null, null]);
  set('answer', 'approve');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(path.join(home, 'user')), false, 'the cancelled gh is gone');
});

test('pull requests are found, opened and listed through gh', async () => {
  set('user', 'octo');
  process.env['GITHUB_TOKEN'] = 'a-token-from-the-shell';
  const { ghGithub: gh, githubLoginStatus } = await import('../server/githubCli.ts');
  const pr = { target: 'development', title: 't', body: 'b' };
  try {
    assert.equal((await githubLoginStatus(true)).username, 'octo');
    assert.deepEqual(await gh.findOpenPullRequest('acme/shop', 'feature/old', 'development'), { number: 3, url: 'https://github.com/acme/shop/pull/3' });
    assert.equal(await gh.findOpenPullRequest('acme/shop', 'feature/none', 'development'), null);
    const created = await gh.createPullRequest('acme/shop', { ...pr, source: 'feature/#12+ü', title: 'New "é"', body: 'x'.repeat(200_000) });
    assert.deepEqual({ ...posts.at(-1)!.body, body: posts.at(-1)!.body.body.length }, { title: 'New "é"', head: 'feature/#12+ü', base: 'development', body: 65_000 });
    assert.deepEqual((await gh.listOpenPullRequests('acme/shop')).map((x) => [x.number, x.source]), [[3, 'feature/old'], [created.number, 'feature/#12+ü']]);
    assert.ok(calls().every((c) => !c.tokenInEnv), 'only the gh sign-in is used');

    await assert.rejects(gh.createPullRequest('acme/shop', { ...pr, source: 'empty' }), /No commits between development and empty/);
    await assert.rejects(gh.listOpenPullRequests('acme/secret'), /can't list pull requests in this repository/);
    set('offline', '1');
    await assert.rejects(gh.listOpenPullRequests('acme/shop'), /GitHub could not be reached/);
    assert.equal((await githubLoginStatus(true)).state, 'signed_in', 'being offline is not being signed out');
    set('offline', null);
    await assert.rejects(gh.listOpenPullRequests('acme/expired'), /ended your sign-in/);
  } finally {
    delete process.env['GITHUB_TOKEN'];
  }
});

test('the sign-ins of earlier versions are deleted', async () => {
  const dir = path.join(home, 'old-data');
  fs.mkdirSync(path.join(dir, 'github-browser'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'github-session.json'), '{}');
  const code = `
    import { DatabaseSync } from 'node:sqlite';
    const old = new DatabaseSync(process.env.MERGEFALCON_DATA_DIR + '/mergefalcon.db');
    old.exec("CREATE TABLE app_secrets (name TEXT); INSERT INTO app_secrets VALUES ('github_token')");
    old.close();
    const { getAppDb } = await import('./server/appStore.ts');
    console.log(getAppDb().prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'app_secrets'").get().n);`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, MERGEFALCON_DATA_DIR: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(out.trim(), '0');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('github')), []);
});

test('repositories, comparison, conflicts, checks and merging through gh', async () => {
  set('user', 'octo');
  const { ghGithub } = await import('../server/githubCli.ts');
  const repos = await ghGithub.listRepositories();
  assert.deepEqual([repos.length, repos[0].fullName, repos[0].canPush, repos[1].canPush], [101, 'acme/r1-0', true, false]);
  assert.deepEqual((await ghGithub.getRepository('acme/squash'))?.mergeMethods, ['squash']);
  assert.equal(await ghGithub.getRepository('acme/none'), null);
  assert.deepEqual(await ghGithub.compare('acme/shop', 'feature/new', 'development'), { ahead: 1, commits: ['Title'], files: ['a.js'] });
  assert.equal(await ghGithub.compare('acme/shop', 'nope', 'development'), null);
  const pr = await ghGithub.readPullRequest('acme/shop', 77);
  assert.deepEqual([pr.open, pr.mergeable, pr.state, pr.headSha], [true, false, 'dirty', 'abc']);
  assert.deepEqual(await ghGithub.readChecks('acme/shop', 77), { checks: 'running', review: 'required' });
  assert.deepEqual(await ghGithub.listConflicts('acme/shop'), { conflicting: [1, 9], undecided: true }, 'every page is read');
  assert.deepEqual(await ghGithub.mergePullRequest('acme/shop', 77, 'merge', 'abc'), { commit: 'def' });
  assert.deepEqual(await ghGithub.mergePullRequest('acme/shop', 77, 'merge', 'old'), { refused: 'Head branch was modified' });
  assert.ok(!calls().some((c) => c.tokenInEnv));
});

test('GitHub never sends a code: tries again by itself, then says so instead of waiting forever', async () => {
  set('user', null);
  process.env['MERGEFALCON_GH_PATH'] = FAKE_GH;
  process.env['MERGEFALCON_CODE_TIMEOUT_MS'] = '1500';
  await until((s) => s.state === 'signed_out');
  set('silent', '1');
  await srv.call('POST', '/api/github-login');
  assert.equal((await until((s) => s.code)).code, 'AB12-CD34', 'the second try shows the code');
  await srv.call('POST', '/api/github-login/cancel');
  set('silent', '3');
  await srv.call('POST', '/api/github-login');
  const s = await until((x) => x.state === 'signed_out' && x.error);
  assert.match(s.error, /did not send a code/);
  assert.equal(fs.readFileSync(path.join(home, 'silent'), 'utf8'), '0', 'three tries');
  delete process.env['MERGEFALCON_CODE_TIMEOUT_MS'];
});

test('the code is found in any shape, and unknown text is shown as it is instead of hidden', async () => {
  const { findLoginCode } = await import('../server/githubCli.ts');
  for (const [text, code] of [
    ['! First copy your one-time code: AB12-CD34\nOpen this URL', 'AB12-CD34'],
    ['! First copy your one-time code: ABCDE-12345\n', 'ABCDE-12345'],
    ['one-time code: ABC-DEF-GHI\n', 'ABC-DEF-GHI'],
    ['one-time code: ABCD1234\n', 'ABCD1234'],
    ['! One-time code (AB12-CD34) copied to clipboard', null],
    ['Failed to copy one-time code to clipboard', null],
  ] as const) assert.equal(findLoginCode(text), code ?? (text.includes('(') ? 'AB12-CD34' : null), text);
  set('user', null);
  await until((s) => s.state === 'signed_out');
  for (const [prompt, code, shown] of [
    ['\u001b[0;33m!\u001b[0m First copy your one-time code: \u001b[0;1;39mAB12-CD34\u001b[0m\n', 'AB12-CD34', null],
    ['Type xy.99 at https://github.com/login/device\n', null, 'Type xy.99 at https://github.com/login/device'],
  ] as const) {
    set('prompt', prompt);
    await srv.call('POST', '/api/github-login');
    const s = await until((x) => x.code || x.instructions);
    assert.deepEqual([s.code, s.instructions], [code, shown]);
    await srv.call('POST', '/api/github-login/cancel');
  }
  set('prompt', null);
});
