/**
 * End-to-end journeys over real HTTP, as the one person using MergeFalcon on this machine.
 * AI answers come from a local sample server (no key, no network); git work happens in real
 * temporary repositories with a bare "origin".
 *
 *   npm run test:e2e        (also runs as part of npm test)
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareTestEnv, startTestServerFromApp, type TestServer } from './helpers.ts';

prepareTestEnv();
process.env['AI_ALLOWED_PRIVATE_HOSTS'] = '127.0.0.1';
// The sample AI answers every conflict with this merged file.
const MERGED = 'start\nfrom development\nfrom feature\n';
process.env['MOCK_AI_OVERRIDES'] = JSON.stringify({ resolvedContent: MERGED });

const { startMockAiServer } = await import('./fixtures/mockAiServer.ts');

let srv: TestServer;
let mock: Awaited<ReturnType<typeof startMockAiServer>>;
const state: { providerId?: string } = {};

before(async () => {
  mock = await startMockAiServer(0);
  const { createApp } = await import('../server.ts');
  // Stand-in GitHub login (merges refuse to start without one); the test repo is not on GitHub.
  srv = await startTestServerFromApp(await createApp({ frontend: false, projectDeps: { githubSignedIn: () => true } }));
});
after(async () => {
  await srv.close();
  await mock.close();
});

test('journey 1: first run — connect an AI provider and check it answers', async () => {
  const saved = await srv.call('POST', '/api/ai-settings', {
    body: {
      provider: 'openai_compatible',
      label: 'Local sample AI',
      model: 'sample-model',
      baseUrl: mock.baseUrl,
      apiKey: 'sk-e2e-fake-key-1234',
      isActive: true,
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  state.providerId = saved.body.provider?.id ?? saved.body.config?.id ?? saved.body.id;
  assert.ok(state.providerId, `provider id in ${JSON.stringify(saved.body)}`);

  const list = await srv.call('GET', '/api/ai-settings');
  const text = JSON.stringify(list.body);
  assert.ok(!text.includes('sk-e2e-fake-key-1234'), 'the API key is never sent back to the browser');
  assert.ok(text.includes('1234'), 'only a masked hint is shown');

  const tested = await srv.call('POST', `/api/ai-settings/${state.providerId}/test`);
  assert.equal(tested.status, 200, JSON.stringify(tested.body));
  assert.equal(mock.requests.at(-1)?.authorization, 'Bearer sk-e2e-fake-key-1234', 'the decrypted key reaches the AI');
});

test('journey 2: create a project, set it up, and merge a conflicting branch with the configured AI', async () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-e2e-'));
  try {
    const origin = path.join(root, 'origin.git');
    const project = path.join(root, 'shop');
    fs.mkdirSync(project);
    git(root, 'init', '-q', '--bare', '-b', 'development', origin);
    git(project, 'clone', '-q', origin, 'web');
    const web = path.join(project, 'web');
    git(web, 'config', 'user.email', 'dev@example.com');
    git(web, 'config', 'user.name', 'Dev');
    git(web, 'checkout', '-q', '-b', 'development');
    const commit = (content: string, msg: string) => {
      fs.writeFileSync(path.join(web, 'notes.txt'), content);
      git(web, 'commit', '-qam', msg);
    };
    fs.writeFileSync(path.join(web, 'notes.txt'), 'start\n');
    git(web, 'add', '.');
    git(web, 'commit', '-qm', 'init');
    git(web, 'push', '-q', 'origin', 'development');
    git(web, 'checkout', '-q', '-b', 'feature/test-branch');
    commit('start\nfrom feature\n', 'feature change');
    git(web, 'push', '-q', 'origin', 'feature/test-branch');
    git(web, 'checkout', '-q', 'development');
    commit('start\nfrom development\n', 'development change');
    git(web, 'push', '-q', 'origin', 'development');

    const created = await srv.call('POST', '/api/projects', { body: { name: 'Shop', path: project } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.project.id;
    const configured = await srv.call('PUT', `/api/projects/${id}`, {
      body: {
        techStack: 'Node.js',
        familiarity: 'Moderate',
        branches: ['development', 'main'],
        repositories: ['web'],
        team: [{ name: 'Ravi', role: 'QA' }],
        description: 'Shop notes.',
        mergeMode: 'direct',
        aiChangeAnalysis: true,
      },
    });
    assert.deepEqual(configured.body.project.missing, []);

    const readiness = await srv.call('GET', `/api/projects/${id}/merge-readiness`);
    assert.equal(readiness.body.ai.configured, true, 'the provider from journey 1 is active');

    const aiCallsBefore = mock.requests.length;
    const started = await srv.call('POST', `/api/projects/${id}/merges`, {
      body: { sourceBranch: 'feature/test-branch', targetBranch: 'development' },
    });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    let run = started.body.run;
    for (let i = 0; i < 200 && run.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await srv.call('GET', `/api/projects/${id}/merges/${run.id}`)).body.run;
    }
    assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
    assert.equal(run.results[0].conflicts[0].file, 'notes.txt');
    assert.ok(mock.requests.length >= aiCallsBefore + 2, 'the AI analysed the changes and resolved the conflict');
    assert.equal(git(origin, 'show', 'development:notes.txt'), MERGED, 'the resolved merge is on origin');

    const history = await srv.call('GET', `/api/projects/${id}/merges`);
    assert.equal(history.body.runs[0].id, run.id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('journey 3: an AI provider rejecting its key gets a clear message', async () => {
  const http = await import('node:http');
  const reject = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Incorrect API key provided.' } }));
  });
  await new Promise<void>((r) => reject.listen(0, '127.0.0.1', () => r()));
  const { port } = reject.address() as import('node:net').AddressInfo;
  try {
    const saved = await srv.call('POST', '/api/ai-settings', {
      body: { provider: 'openai_compatible', label: 'Bad key', model: 'm', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'wrong-key', isActive: false },
    });
    const id = saved.body.provider?.id ?? saved.body.config?.id ?? saved.body.id;
    const tested = await srv.call('POST', `/api/ai-settings/${id}/test`);
    assert.notEqual(tested.status, 401);
    assert.match(JSON.stringify(tested.body), /rejected the API key/);
  } finally {
    reject.close();
  }
});
