/**
 * Bugs found by review, each with the behaviour that must not come back. Real git repositories,
 * a fake GitHub API on this machine and stand-in AI replies: nothing leaves the machine.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { prepareTestEnv, startTestServerFromApp, type TestServer } from './helpers.ts';
import type { MergeAi, PullRequestProvider } from '../server/gitMerge.ts';

prepareTestEnv();

const root = path.resolve(import.meta.dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-regress-'));
const FAKE_TOKEN = `ghp_${'a'.repeat(36)}`;
const servers: { close: () => unknown }[] = [];
const apiCalls: { method: string; url: string; body: any }[] = [];
const aiFiles: string[] = [];
const prs: { source: string; target: string; body: string }[] = [];

const fakeAi: MergeAi = {
  async summarizeChanges() {
    return '';
  },
  async reviewChanges() {
    return { verdict: 'Approve', summary: 'ok', findings: [] };
  },
  async resolveConflict(ctx) {
    aiFiles.push(ctx.file);
    return { resolvedContent: `${ctx.target}${ctx.source}`, explanation: 'kept both', confidence: 'High' };
  },
};
const fakePrs: PullRequestProvider = {
  async ensurePullRequest(p) {
    prs.push({ source: p.source, target: p.target, body: p.body });
    return { number: prs.length, url: `https://github.com/acme/app/pull/${prs.length}`, created: true };
  },
  async isMerged() {
    return true;
  },
  async findOpenPullRequest() {
    return null;
  },
  async commentOnPullRequest() {
    return true;
  },
};

let srv: TestServer;
let tokenOnly: TestServer;

before(async () => {
  const github = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      const body = text ? JSON.parse(text) : null;
      apiCalls.push({ method: req.method!, url: req.url!, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && (body.body?.length ?? 0) > 65_536) res.writeHead(422).end('{"message":"body is too long"}');
      else if (req.method === 'POST') res.writeHead(201).end('{"number":50,"html_url":"https://github.com/acme/app/pull/50"}');
      else res.end(req.url === '/user' ? '{"login":"octo"}' : '[]');
    });
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  servers.push(github);
  process.env['MERGEFALCON_GITHUB_API_URL'] = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  const { createApp } = await import('../server.ts');
  tokenOnly = await startTestServerFromApp(await createApp({ frontend: false, projectDeps: { mergeAi: () => fakeAi } }));
  srv = await startTestServerFromApp(await createApp({ frontend: false, projectDeps: { mergeAi: () => fakeAi, pullRequests: fakePrs, githubSignedIn: () => true } }));
  servers.push(srv, tokenOnly);
});
after(async () => {
  for (const s of servers) await s.close();
  fs.rmSync(work, { recursive: true, force: true });
});

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function commit(repo: string, file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', `change ${file}`);
}

/** A clone at <project>/app whose origin looks like github.com/acme/app but is a folder. */
function makeRepo(files: Record<string, string> = { 'a.txt': 'base\n' }) {
  const dir = fs.mkdtempSync(path.join(work, 'case-'));
  const origin = path.join(dir, 'origin.git');
  const project = path.join(dir, 'project');
  const clone = path.join(project, 'app');
  fs.mkdirSync(project);
  sh(dir, 'init', '-q', '--bare', '-b', 'dev', origin);
  sh(project, 'clone', '-q', origin, 'app');
  sh(clone, 'config', 'user.email', 'dev@example.com');
  sh(clone, 'config', 'user.name', 'Dev');
  sh(clone, 'checkout', '-q', '-b', 'dev');
  for (const [f, c] of Object.entries(files)) commit(clone, f, c);
  sh(clone, 'push', '-q', 'origin', 'dev');
  const url = 'git@github.com:acme/app.git';
  sh(clone, 'remote', 'set-url', 'origin', url);
  sh(clone, 'config', `url.${origin}.insteadOf`, url);
  const branch = (name: string, file: string, content: string) => {
    sh(clone, 'checkout', '-q', '-b', name, 'dev');
    commit(clone, file, content);
    sh(clone, 'push', '-q', 'origin', name);
    sh(clone, 'checkout', '-q', 'dev');
  };
  return { project, origin, clone, branch };
}

async function setUp(on: TestServer, project: string, extra: Record<string, unknown> = {}): Promise<string> {
  process.env['APP_URL'] = on.origin;
  const id = (await on.call('POST', '/api/projects', { body: { name: 'App', path: project } })).body.project.id;
  const saved = await on.call('PUT', `/api/projects/${id}`, { body: { techStack: 'Node', familiarity: 'Strong', branches: ['dev'], repositories: ['app'], description: 'x', ...extra } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return id;
}

async function run(on: TestServer, id: string, route: string, body: unknown) {
  const started = await on.call('POST', `/api/projects/${id}/${route}`, { body });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  for (let i = 0; i < 400; i++) {
    const r = (await on.call('GET', `/api/projects/${id}/merges/${started.body.run.id}`)).body.run;
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('run did not finish');
}

test('a saved GitHub token is enough to merge and to open pull requests', async () => {
  const { setAppSecret, deleteAppSecret } = await import('../server/appStore.ts');
  setAppSecret('github_token', FAKE_TOKEN);
  try {
    const { project, branch } = makeRepo();
    branch('one', 'new.txt', 'x\n');
    const id = await setUp(tokenOnly, project);
    const opened = () => apiCalls.filter((c) => c.method === 'POST' && c.url === '/repos/acme/app/pulls').length;
    const merged = await run(tokenOnly, id, 'merges', { sources: ['one'], targetBranch: 'dev' });
    assert.equal(merged.status, 'succeeded', JSON.stringify(merged.results));
    assert.equal(merged.results[0].prNumber, 50);
    assert.equal(opened(), 1);
    const prRun = await run(tokenOnly, id, 'pull-requests', { items: [{ repository: 'app', sourceBranch: 'one', targetBranch: 'dev' }] });
    assert.equal(prRun.status, 'succeeded', JSON.stringify(prRun.results));
    assert.equal(opened(), 2);
  } finally {
    deleteAppSecret('github_token');
  }
});

test('a very large change still gets a description GitHub accepts', async () => {
  const { setAppSecret, deleteAppSecret } = await import('../server/appStore.ts');
  setAppSecret('github_token', FAKE_TOKEN);
  try {
    const { project, clone } = makeRepo();
    sh(clone, 'checkout', '-q', '-b', 'big');
    fs.mkdirSync(path.join(clone, 'some/long/folder/name'), { recursive: true });
    for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(clone, `some/long/folder/name/file-number-${i}.txt`), 'x\n');
    commit(clone, 'last.txt', 'x\n');
    sh(clone, 'push', '-q', 'origin', 'big');
    const r = await run(tokenOnly, await setUp(tokenOnly, project), 'merges', { sources: ['big'], targetBranch: 'dev' });
    assert.equal(r.status, 'succeeded', JSON.stringify(r.results));
    const body = apiCalls.filter((c) => c.method === 'POST').at(-1)!.body.body as string;
    assert.match(body, /and \d+ more files/);
    assert.match(body, /1501 files changed/);
  } finally {
    deleteAppSecret('github_token');
  }
});

test('approval mode queue: a conflict between two sources is found and resolved, and the target is untouched', async () => {
  const { project, origin, branch } = makeRepo();
  branch('one', 'a.txt', 'one\n');
  branch('two', 'a.txt', 'two\n');
  branch('three', 'c.txt', 'three\n');
  const before = sh(origin, 'rev-parse', 'dev');
  prs.length = 0;
  const r = await run(srv, await setUp(srv, project), 'merges', { sources: ['one', 'two', 'three'], targetBranch: 'dev' });
  assert.equal(r.status, 'succeeded', JSON.stringify(r.steps));
  assert.deepEqual(r.results.map((x: any) => [x.source, x.status, x.conflicts.length]), [['one', 'awaiting_review', 0], ['two', 'awaiting_review', 1], ['three', 'awaiting_review', 0]]);
  assert.equal(sh(origin, 'rev-parse', 'dev'), before);

  const resolution = r.results[1].resolutionBranch;
  assert.equal(sh(origin, 'show', `${resolution}:a.txt`), 'one\ntwo\n');
  assert.deepEqual(r.results[1].includes, ['one']);
  assert.deepEqual(r.results[2].mergeAfter, [`pull request #${r.results[1].resolutionPrNumber}`]);
  assert.match(prs.find((p) => p.source === resolution)!.body, /also contains one/);
  // What a person does next on GitHub: merge them in order. Nothing conflicts.
  const landing = path.join(path.dirname(origin), 'landing');
  sh(path.dirname(origin), 'clone', '-q', origin, landing);
  for (const b of [resolution, 'three']) sh(landing, '-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '-m', b, `origin/${b}`);
  assert.equal(fs.readFileSync(path.join(landing, 'a.txt'), 'utf8'), 'one\ntwo\n');
});

test('approval mode queue: a source that failed is not part of what comes after it', async () => {
  const { project, origin, branch } = makeRepo();
  branch('bad', 'a.txt', 'bad\n');
  branch('good', 'a.txt', 'good\n');
  const id = await setUp(srv, project, { testCommand: '! grep -q bad a.txt' });
  const r = await run(srv, id, 'merges', { sources: ['bad', 'good'], targetBranch: 'dev', onFailure: 'skip' });
  assert.deepEqual(r.results.map((x: any) => [x.status, x.conflicts.length]), [['failed', 0], ['awaiting_review', 0]]);
  assert.equal(r.results[1].mergeAfter, undefined);
  assert.equal(sh(origin, 'for-each-ref', 'refs/heads/mergefalcon'), '');
});

test('approval mode queue: a push to the target while the queue runs is picked up', async () => {
  const { project, clone, origin, branch } = makeRepo();
  branch('one', 'a.txt', 'one\n');
  branch('two', 'a.txt', 'two\n');
  // The test command of the first source stands in for a colleague pushing meanwhile.
  commit(clone, 'colleague.txt', 'hello\n');
  const push = `git -C '${clone}' push -q origin dev`;
  const r = await run(srv, await setUp(srv, project, { testCommand: push }), 'merges', { sources: ['one', 'two'], targetBranch: 'dev' });
  assert.equal(r.status, 'succeeded', JSON.stringify(r.steps));
  assert.equal(sh(origin, 'show', `${r.results[1].resolutionBranch}:colleague.txt`), 'hello\n');
});

test('conflicts in files with accents, spaces and other alphabets are resolved', async () => {
  const names = ['café.txt', 'my file.txt', 'ગુજરાતી.txt'];
  const { project, clone } = makeRepo(Object.fromEntries(names.map((n) => [n, 'base\n'])));
  sh(clone, 'checkout', '-q', '-b', 'names', 'dev');
  for (const n of names) commit(clone, n, 'theirs\n');
  sh(clone, 'push', '-q', 'origin', 'names');
  sh(clone, 'checkout', '-q', 'dev');
  for (const n of names) commit(clone, n, 'ours\n');
  sh(clone, 'push', '-q', 'origin', 'dev');
  aiFiles.length = 0;
  const r = await run(srv, await setUp(srv, project), 'merges', { sources: ['names'], targetBranch: 'dev' });
  assert.equal(r.status, 'succeeded', JSON.stringify(r.results));
  assert.deepEqual(aiFiles.map((f) => f.normalize('NFC')).sort(), names.map((f) => f.normalize('NFC')).sort());
});

test('branch names git accepts are accepted; unsafe ones are not', async () => {
  const { isValidBranchName } = await import('../server/gitMerge.ts');
  for (const b of ['main', 'feature/#12', 'fix+x', 'user@home', 'feature/ü', 'release-1.2_x']) assert.equal(isValidBranchName(b), true, b);
  for (const b of ['', '-x', '--force', '/a', 'a/', 'a//b', 'a..b', 'a@{1}', '@', 'a.lock', 'a.lock/b', '.a', 'a/.b', 'a.', 'a b', 'a:b', 'a~1', 'a^', 'a?', 'a*', 'a[b', 'a\\b', 'a;b', 'a$(b)', 'a`b`', 'a"b', "a'b", 'a\nb', 'x'.repeat(201)]) {
    assert.equal(isValidBranchName(b), false, JSON.stringify(b));
  }
  const { project, branch } = makeRepo();
  branch('feature/#12+ü', 'b.txt', 'x\n');
  const r = await run(srv, await setUp(srv, project), 'merges', { sources: ['feature/#12+ü'], targetBranch: 'dev' });
  assert.equal(r.status, 'succeeded', JSON.stringify(r.results));
});

test('a refused AI settings save keeps the active provider, and deleting it activates no other', async () => {
  process.env['APP_URL'] = srv.origin;
  const add = async (label: string, isActive: boolean) =>
    (await srv.call('POST', '/api/ai-settings', { body: { provider: 'openai', model: 'm', label, apiKey: 'not-a-real-key', isActive } })).body.provider.id as string;
  const active = async () => (await srv.call('GET', '/api/ai-settings')).body.active;
  const first = await add('First', true);
  await add('Second', false);
  assert.equal((await srv.call('POST', '/api/ai-settings', { body: { provider: 'openai', model: 'm2', isActive: true } })).status, 400);
  assert.equal((await active()).label, 'First');
  assert.equal((await srv.call('DELETE', `/api/ai-settings/${first}`)).status, 200);
  assert.equal((await active()).configured, false);
});

test('the page works on any port, and other sites are still refused', async () => {
  process.env['APP_URL'] = 'http://localhost:3000';
  const port = new URL(srv.base).port;
  const create = (origin: string, headers?: Record<string, string>) => srv.call('POST', '/api/projects', { body: { name: 'P', path: work }, origin, headers });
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

// ---------------------------------------------------------------- Claude replies

async function askClaude(replies: (sent: any) => Response) {
  const { runStructuredAiWithConfig } = await import('../server/aiProvider.ts');
  const real = globalThis.fetch;
  const sent: any[] = [];
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    return replies(sent.at(-1));
  }) as unknown as typeof fetch;
  try {
    const cfg = { id: 'x', provider: 'anthropic', label: 'Claude', model: 'm', baseUrl: '', apiKey: 'k', isActive: true } as const;
    return { sent, out: await runStructuredAiWithConfig(cfg, 's', 'u', {}).catch((e: Error) => e) };
  } finally {
    globalThis.fetch = real;
  }
}

/** A streamed reply, cut into small pieces to prove that split lines and letters are put together. */
function stream(text: string, stopReason: string | null): Response {
  const events = [
    { type: 'message_start' },
    ...(text.match(/[\s\S]{1,900}/g) ?? []).map((t) => ({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } })),
    ...(stopReason ? [{ type: 'message_delta', delta: { stop_reason: stopReason } }, { type: 'message_stop' }] : []),
  ];
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 97) c.enqueue(bytes.slice(i, i + 97));
        c.close();
      },
    })
  );
}

test('Claude: a long file comes back whole', async () => {
  const file = 'const naïve = "ü";\n'.repeat(3000);
  const { sent, out } = await askClaude(() => stream(JSON.stringify({ resolvedContent: file }), 'end_turn'));
  assert.equal((out as any).resolvedContent, file);
  assert.ok(sent[0].max_tokens >= 32_000 && sent[0].stream === true);
});

test('Claude: cut off, dropped and refused replies are explained', async () => {
  assert.match(String((await askClaude(() => stream('{"a":"b', 'max_tokens'))).out), /cut off at the model's output limit/);
  assert.match(String((await askClaude(() => stream('{"a":"b', null))).out), /closed before the reply was complete/);
  const older = await askClaude((s) =>
    s.max_tokens > 8192
      ? new Response(JSON.stringify({ error: { message: `max_tokens: ${s.max_tokens} > 8192, which is the maximum allowed number of output tokens for m` } }), { status: 400 })
      : stream('{"ok":true}', 'end_turn')
  );
  assert.deepEqual([older.sent.map((s) => s.max_tokens), older.out], [[32_000, 8192], { ok: true }]);
});
