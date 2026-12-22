/**
 * Projects and the automated merge, against real git repositories on disk: a bare "origin",
 * a clone inside the project folder, and branches that do and don't conflict. The AI is a
 * stand-in so the test runs offline; GitHub is not used (no token).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareTestEnv, type TestServer } from './helpers.ts';
import { stripUrlCredentials, validateResolvedFile, type MergeAi, type PullRequestProvider } from '../server/gitMerge.ts';

prepareTestEnv();

let srv: TestServer;
let work: string;
let aiMode: 'combine' | 'markers' | 'keep-target' | 'masked' | 'off' = 'combine';
// Stands in for Settings > GitHub login.
let githubSignedIn = true;
// Stands in for the Playwright GitHub window.
const prCalls: { owner: string; repo: string; source: string; target: string; body: string }[] = [];
let prFails = false;
const fakePullRequests: PullRequestProvider = {
  async ensurePullRequest(p) {
    prCalls.push({ owner: p.owner, repo: p.repo, source: p.source, target: p.target, body: p.body });
    if (prFails) throw new Error('The GitHub window was closed.');
    return { number: 42, url: `https://github.com/${p.owner}/${p.repo}/pull/42`, created: true };
  },
  async isMerged() {
    return true;
  },
  async findOpenPullRequest(owner, repo, source, target) {
    findCalls.push(`${owner}/${repo} ${source}->${target}`);
    return openPr ? { number: openPr, url: `https://github.com/${owner}/${repo}/pull/${openPr}` } : null;
  },
  async commentOnPullRequest(owner, repo, number, body) {
    comments.push({ pr: `${owner}/${repo}#${number}`, body });
    return true;
  },
  async listOpenPullRequests(owner, repo, target) {
    return [7, 9].map((n) => ({ number: n, url: `https://github.com/${owner}/${repo}/pull/${n}`, title: `Change ${n}`, author: 'dev', source: `feature/${n}`, target: target ?? 'development', draft: false }));
  },
};
const findCalls: string[] = [];
let openPr: number | null = null;
const comments: { pr: string; body: string }[] = [];
const aiCalls: string[] = [];
const summarizeCalls: string[] = [];
const reviewCalls: { source: string; target: string; diff: string }[] = [];

const fakeAi: MergeAi = {
  async summarizeChanges(ctx) {
    summarizeCalls.push(ctx.sourceBranch);
    return `Summary of ${ctx.commits.length} commits`;
  },
  async reviewChanges(ctx) {
    reviewCalls.push({ source: ctx.sourceBranch, target: ctx.targetBranch, diff: ctx.diff });
    return {
      verdict: 'Request changes',
      summary: `Reviewed ${ctx.commits.length} commit(s)`,
      findings: [{ severity: 'High', file: 'extra.txt', line: '1', title: 'Unclear file', detail: 'extra.txt has no purpose', suggestion: 'Remove it' }],
    };
  },
  async resolveConflict(ctx) {
    aiCalls.push(ctx.file);
    assert.ok(ctx.conflicted.includes('<<<<<<<'), 'AI gets the conflicted file');
    assert.ok(ctx.projectContext.includes('Tech stack: Node'), 'AI gets the project context');
    if (aiMode === 'markers') return { resolvedContent: ctx.conflicted, explanation: 'kept markers', confidence: 'Low' };
    if (aiMode === 'masked') return { resolvedContent: 'const key = "[REDACTED_KEY]";\n', explanation: 'kept both', confidence: 'High' };
    if (aiMode === 'keep-target') return { resolvedContent: ctx.target ?? '', explanation: 'target already covers it', confidence: 'High' };
    // Keep both sides: every line from target, then the source lines target doesn't have.
    const t = (ctx.target ?? '').split('\n');
    const s = (ctx.source ?? '').split('\n').filter((l) => !t.includes(l));
    return { resolvedContent: [...t.filter(Boolean), ...s.filter(Boolean)].join('\n') + '\n', explanation: 'kept both', confidence: 'High' };
  },
};

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}

function commitFile(repo: string, file: string, content: string, msg: string) {
  fs.writeFileSync(path.join(repo, file), content);
  sh(repo, 'add', file);
  sh(repo, 'commit', '-q', '-m', msg);
}

/** origin (bare) + clone at <project>/app with branches development, feature/clean, feature/conflict. */
function makeRepo(): { project: string; origin: string; clone: string } {
  const root = fs.mkdtempSync(path.join(work, 'case-'));
  const origin = path.join(root, 'origin.git');
  const project = path.join(root, 'project');
  const clone = path.join(project, 'app');
  fs.mkdirSync(project);
  sh(root, 'init', '-q', '--bare', '-b', 'development', origin);
  sh(project, 'clone', '-q', origin, 'app');
  sh(clone, 'config', 'user.email', 'dev@example.com');
  sh(clone, 'config', 'user.name', 'Dev');
  sh(clone, 'checkout', '-q', '-b', 'development');
  commitFile(clone, 'config.js', 'const a = 1;\n', 'base');
  commitFile(clone, 'notes.txt', 'start\n', 'notes');
  sh(clone, 'push', '-q', 'origin', 'development');

  sh(clone, 'checkout', '-q', '-b', 'feature/clean');
  commitFile(clone, 'extra.txt', 'new file\n', 'add extra');
  sh(clone, 'push', '-q', 'origin', 'feature/clean');

  sh(clone, 'checkout', '-q', 'development');
  sh(clone, 'checkout', '-q', '-b', 'feature/conflict');
  commitFile(clone, 'config.js', 'const a = 1;\nconst fromFeature = 2;\n', 'feature adds fromFeature');
  sh(clone, 'push', '-q', 'origin', 'feature/conflict');

  sh(clone, 'checkout', '-q', 'development');
  commitFile(clone, 'config.js', 'const a = 1;\nconst fromDev = 3;\n', 'dev adds fromDev');
  sh(clone, 'push', '-q', 'origin', 'development');
  // The user's own checkout sits on another branch with an uncommitted change: must stay untouched.
  sh(clone, 'checkout', '-q', 'feature/clean');
  fs.writeFileSync(path.join(clone, 'wip.txt'), 'work in progress\n');
  return { project, origin, clone };
}

before(async () => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'mergefalcon-merge-test-'));
  const { createApp } = await import('../server.ts');
  const app = await createApp({ frontend: false, projectDeps: { mergeAi: () => (aiMode === 'off' ? null : fakeAi), githubSignedIn: () => githubSignedIn, pullRequests: fakePullRequests } });
  const { startTestServerFromApp } = await import('./helpers.ts');
  srv = await startTestServerFromApp(app);
});
after(async () => {
  await srv.close();
  fs.rmSync(work, { recursive: true, force: true });
});

async function configuredProject(project: string, mergeMode: 'direct' | 'review' = 'direct') {
  const created = await srv.call('POST', '/api/projects', { body: { name: 'Shop', path: project } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.project.id as string;
  assert.deepEqual(created.body.project.missing.length > 0, true, 'a new project is not configured yet');

  const repos = await srv.call('GET', `/api/projects/${id}/repositories`);
  assert.ok(repos.body.repositories.some((r: { path: string }) => r.path === 'app'));

  const saved = await srv.call('PUT', `/api/projects/${id}`, {
    body: {
      techStack: 'Node.js',
      familiarity: 'Strong',
      branches: ['development', 'main'],
      repositories: ['app'],
      team: [{ name: 'Asha', role: 'Developer' }],
      description: 'Online shop backend.',
      mergeMode,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.project.missing, []);
  return id;
}

async function runMerge(id: string, sourceBranch: string, targetBranch: string) {
  const started = await srv.call('POST', `/api/projects/${id}/merges`, { body: { sourceBranch, targetBranch } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run.id as string;
  for (let i = 0; i < 200; i++) {
    const r = await srv.call('GET', `/api/projects/${id}/merges/${runId}`);
    if (r.body.run.status !== 'running') return r.body.run;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('merge did not finish');
}

function originFile(origin: string, branch: string, file: string): string {
  return sh(origin, 'show', `${branch}:${file}`);
}

test('project create validates name and path', async () => {
  assert.equal((await srv.call('POST', '/api/projects', { body: { name: '', path: work } })).status, 400);
  assert.equal((await srv.call('POST', '/api/projects', { body: { name: 'x', path: 'relative/path' } })).status, 400);
  assert.equal((await srv.call('POST', '/api/projects', { body: { name: 'x', path: path.join(work, 'missing') } })).status, 400);
  const ok = await srv.call('POST', '/api/projects', { body: { name: 'Listed', path: work } });
  assert.equal(ok.status, 201);
  const list = await srv.call('GET', '/api/projects');
  assert.ok(list.body.projects.some((p: { name: string }) => p.name === 'Listed'));
  assert.deepEqual(list.body.roles, ['PM', 'Owner', 'Developer', 'DevOps', 'CEO', 'Director', 'QA']);
});

test('project update rejects bad roles, branch names and repos outside the folder', async () => {
  const { project } = makeRepo();
  const id = (await srv.call('POST', '/api/projects', { body: { name: 'V', path: project } })).body.project.id;
  assert.equal((await srv.call('PUT', `/api/projects/${id}`, { body: { team: [{ name: 'A', role: 'Intern' }] } })).status, 400);
  assert.equal((await srv.call('PUT', `/api/projects/${id}`, { body: { branches: ['--force'] } })).status, 400);
  assert.equal((await srv.call('PUT', `/api/projects/${id}`, { body: { repositories: ['../..'] } })).status, 400);
  assert.equal((await srv.call('PUT', `/api/projects/${id}`, { body: { repositories: ['.'] } })).status, 400, 'project root is not a repo here');
});

test('merge is refused until the project is configured', async () => {
  const { project } = makeRepo();
  const id = (await srv.call('POST', '/api/projects', { body: { name: 'New', path: project } })).body.project.id;
  const res = await srv.call('POST', `/api/projects/${id}/merges`, { body: { sourceBranch: 'feature/clean', targetBranch: 'development' } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Finish the project setup/);
});

test('clean merge: source lands in target on origin, user checkout untouched', async () => {
  aiMode = 'combine';
  const { project, origin, clone } = makeRepo();
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/clean', 'development');
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.equal(run.results[0].status, 'merged');
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
  assert.equal(sh(clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feature/clean');
  assert.equal(fs.readFileSync(path.join(clone, 'wip.txt'), 'utf8'), 'work in progress\n');
  assert.equal(sh(clone, 'worktree', 'list').trim().split('\n').length, 1, 'temporary worktree removed');

  const again = await runMerge(id, 'feature/clean', 'development');
  assert.equal(again.results[0].status, 'up_to_date');
});

test('conflicting merge: AI resolves, validation passes, merge is pushed', async () => {
  aiMode = 'combine';
  aiCalls.length = 0;
  const { project, origin } = makeRepo();
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/conflict', 'development');
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.deepEqual(aiCalls, ['config.js']);
  assert.equal(run.results[0].conflicts[0].file, 'config.js');
  const merged = originFile(origin, 'development', 'config.js');
  assert.match(merged, /fromDev/);
  assert.match(merged, /fromFeature/);
  assert.doesNotMatch(merged, /<<<<<<<|>>>>>>>/);
  const parents = sh(origin, 'rev-list', '--parents', '-n', '1', 'development').trim().split(' ');
  assert.equal(parents.length, 3, 'a real merge commit with two parents');
  assert.equal(run.results[0].conflicts[0].kept, 'both');
  assert.equal(run.results[0].noFileChanges, undefined);
});

test('when the AI keeps the target version, the run says no files changed', async () => {
  aiMode = 'keep-target';
  try {
    const { project, origin } = makeRepo();
    const before = originFile(origin, 'development', 'config.js');
    const id = await configuredProject(project);
    const run = await runMerge(id, 'feature/conflict', 'development');
    assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
    assert.equal(run.results[0].conflicts[0].kept, 'target');
    assert.equal(run.results[0].noFileChanges, true);
    assert.ok(run.steps.some((s: { level: string; message: string }) => s.level === 'warning' && /kept development's version unchanged/.test(s.message)));
    assert.ok(run.steps.some((s: { level: string; message: string }) => s.level === 'warning' && /changes no files in development/.test(s.message)));
    assert.equal(originFile(origin, 'development', 'config.js'), before);
  } finally {
    aiMode = 'combine';
  }
});

test('AI output that fails validation is never pushed', async () => {
  aiMode = 'markers';
  const { project, origin } = makeRepo();
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/conflict', 'development');
  assert.equal(run.status, 'failed');
  assert.match(run.results[0].error, /failed validation/);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
});

test('conflicts without an AI provider fail with a clear message and push nothing', async () => {
  aiMode = 'off';
  const { project, origin } = makeRepo();
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/conflict', 'development');
  assert.equal(run.status, 'failed');
  assert.match(run.results[0].error, /Settings/);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
  aiMode = 'combine';
});

test('unknown branch fails cleanly', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/nope', 'development');
  assert.equal(run.status, 'failed');
  assert.equal(run.results[0].status, 'skipped');
  assert.ok(run.steps.some((s: { message: string }) => /feature\/nope was not found in any selected repository/.test(s.message)));
});

test('branches endpoint lists origin branches', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  const res = await srv.call('GET', `/api/projects/${id}/branches?fetch=1`);
  assert.deepEqual(res.body.branches, ['development', 'feature/clean', 'feature/conflict']);
});

test('a merge does not start until GitHub login is done', async () => {
  const { project, origin } = makeRepo();
  const id = await configuredProject(project);
  const before = sh(origin, 'rev-parse', 'development').trim();
  githubSignedIn = false;
  try {
    const readiness = await srv.call('GET', `/api/projects/${id}/merge-readiness`);
    assert.equal(readiness.body.github.signedIn, false);
    const res = await srv.call('POST', `/api/projects/${id}/merges`, { body: { sourceBranch: 'feature/clean', targetBranch: 'development' } });
    assert.equal(res.status, 412);
    assert.match(res.body.error, /Settings > GitHub login/);
    assert.equal((await srv.call('GET', `/api/projects/${id}/merges`)).body.runs.length, 0, 'no run was recorded');
    assert.equal(sh(origin, 'rev-parse', 'development').trim(), before, 'nothing was pushed');
  } finally {
    githubSignedIn = true;
  }
  const readiness = await srv.call('GET', `/api/projects/${id}/merge-readiness`);
  assert.equal(readiness.body.github.signedIn, true);
});

/** Makes the clone's origin look like GitHub; git still fetches and pushes the local bare repo. */
function pretendGithubOrigin(clone: string, origin: string) {
  sh(clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/shop.git');
  sh(clone, 'config', `url.${origin}.insteadOf`, 'git@github.com:acme/shop.git');
}

test('GitHub repos: the pull request is opened (with the analysis) before merging', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const id = await configuredProject(project);
  await srv.call('PUT', `/api/projects/${id}`, { body: { aiChangeAnalysis: true } });
  prCalls.length = 0;
  const run = await runMerge(id, 'feature/clean', 'development');
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.deepEqual(prCalls.map(({ owner, repo, source, target }) => ({ owner, repo, source, target })), [
    { owner: 'acme', repo: 'shop', source: 'feature/clean', target: 'development' },
  ]);
  assert.match(prCalls[0].body, /### Changes[\s\S]*Summary of 1 commits/);
  assert.equal(run.results[0].prNumber, 42);
  assert.equal(run.results[0].prMerged, true);
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
});

test('GitHub repos: if the pull request cannot be opened, nothing is merged or pushed', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project);
  prFails = true;
  try {
    const run = await runMerge(id, 'feature/clean', 'development');
    assert.equal(run.status, 'failed');
    assert.match(run.results[0].error, /pull request could not be opened, so nothing was merged/);
    assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
  } finally {
    prFails = false;
  }
});

test('the target must be one of the project environment branches', async () => {
  const { project, origin } = makeRepo();
  const before = sh(origin, 'rev-parse', 'feature/clean').trim();
  const id = await configuredProject(project);
  const res = await srv.call('POST', `/api/projects/${id}/merges`, { body: { sourceBranch: 'development', targetBranch: 'feature/clean' } });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /one of this project's environment branches: development, main/);
  assert.equal(sh(origin, 'rev-parse', 'feature/clean').trim(), before);
});

// ---------------------------------------------------------------- multi-repo, queue, PR links

/** Adds a second repository <project>/svc (own origin) that has only development. */
function addServiceRepo(project: string): { origin: string; clone: string } {
  const root = path.dirname(project);
  const origin = path.join(root, 'svc-origin.git');
  const clone = path.join(project, 'svc');
  sh(root, 'init', '-q', '--bare', '-b', 'development', origin);
  sh(project, 'clone', '-q', origin, 'svc');
  sh(clone, 'config', 'user.email', 'dev@example.com');
  sh(clone, 'config', 'user.name', 'Dev');
  sh(clone, 'checkout', '-q', '-b', 'development');
  commitFile(clone, 'service.txt', 'svc\n', 'svc base');
  sh(clone, 'push', '-q', 'origin', 'development');
  return { origin, clone };
}

async function waitRun(id: string, started: { status: number; body: { run: { id: string } } }) {
  assert.equal(started.status, 202, JSON.stringify(started.body));
  for (let i = 0; i < 300; i++) {
    const r = await srv.call('GET', `/api/projects/${id}/merges/${started.body.run.id}`);
    if (r.body.run.status !== 'running') return r.body.run;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('run did not finish');
}

const post = (id: string, what: string, body: unknown) => srv.call('POST', `/api/projects/${id}/${what}`, { body });

test('multi-repo: a repository without the source branch is skipped, not failed', async () => {
  const { project, origin } = makeRepo();
  const svc = addServiceRepo(project);
  const id = await configuredProject(project);
  assert.equal((await srv.call('PUT', `/api/projects/${id}`, { body: { repositories: ['app', 'svc'] } })).status, 200);
  const svcBefore = sh(svc.origin, 'rev-parse', 'development').trim();
  const run = await waitRun(id, await post(id, 'merges', { sources: ['feature/clean'], targetBranch: 'development' }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  const byRepo = Object.fromEntries(run.results.map((r: { repo: string; status: string }) => [r.repo, r.status]));
  assert.deepEqual(byRepo, { app: 'merged', svc: 'skipped' });
  assert.match(run.results.find((r: { repo: string }) => r.repo === 'svc').skippedReason, /no branch "feature\/clean"/);
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
  assert.equal(sh(svc.origin, 'rev-parse', 'development').trim(), svcBefore);
});

test('merge queue: several sources merge in order, each on top of the last', async () => {
  aiMode = 'combine';
  const { project, origin } = makeRepo();
  const id = await configuredProject(project);
  const run = await waitRun(id, await post(id, 'merges', { sources: ['feature/clean', 'feature/conflict'], targetBranch: 'development' }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.deepEqual(run.sources, ['feature/clean', 'feature/conflict']);
  assert.deepEqual(run.results.map((r: { source: string; status: string }) => `${r.source}:${r.status}`), ['feature/clean:merged', 'feature/conflict:merged']);
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
  assert.match(originFile(origin, 'development', 'config.js'), /fromFeature/);
  const history = sh(origin, 'log', '--format=%s', 'development').split('\n');
  assert.ok(history.indexOf("Merge branch 'feature/conflict' into development") < history.indexOf("Merge branch 'feature/clean' into development"), 'clean merged first');
});

test('merge queue: stop on failure leaves the rest; skip continues', async () => {
  const a = makeRepo();
  const idA = await configuredProject(a.project);
  const before = sh(a.origin, 'rev-parse', 'development').trim();
  const stopped = await waitRun(idA, await post(idA, 'merges', { sources: ['feature/nope', 'feature/clean'], targetBranch: 'development', onFailure: 'stop' }));
  assert.equal(stopped.status, 'failed');
  assert.ok(stopped.steps.some((s: { message: string }) => /1 remaining source\(s\) were not merged/.test(s.message)));
  assert.equal(sh(a.origin, 'rev-parse', 'development').trim(), before, 'nothing merged after the stop');

  const b = makeRepo();
  const idB = await configuredProject(b.project);
  const skipped = await waitRun(idB, await post(idB, 'merges', { sources: ['feature/nope', 'feature/clean'], targetBranch: 'development', onFailure: 'skip' }));
  assert.equal(skipped.status, 'failed', 'still reported, one source failed');
  assert.equal(originFile(b.origin, 'development', 'extra.txt'), 'new file\n', 'the next source was merged');
});

test('merge queue rejects invalid sources and a source equal to the target', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  assert.equal((await post(id, 'merges', { sources: [], targetBranch: 'development' })).status, 400);
  assert.equal((await post(id, 'merges', { sources: ['--force'], targetBranch: 'development' })).status, 400);
  assert.equal((await post(id, 'merges', { sources: ['development'], targetBranch: 'development' })).status, 400);
  assert.equal((await post(id, 'merges', { sources: ['https://evil.example/acme/shop/pull/1'], targetBranch: 'development' })).status, 400);
});

test('pull request links: the existing PR is merged as is, no new PR is opened', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  sh(origin, 'update-ref', 'refs/pull/7/head', sh(origin, 'rev-parse', 'feature/clean').trim());
  const id = await configuredProject(project);
  prCalls.length = 0;
  const run = await waitRun(id, await post(id, 'merges', { sources: ['https://github.com/acme/shop/pull/7'], targetBranch: 'development' }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.equal(prCalls.length, 0, 'no new pull request');
  assert.equal(run.results[0].prNumber, 7);
  assert.equal(run.results[0].source, 'acme/shop#7');
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
  assert.equal(sh(origin, 'log', '-1', '--format=%s', 'development').trim(), 'Merge pull request #7 into development');

  // A link to another repository is skipped here.
  const other = await waitRun(id, await post(id, 'merges', { sources: ['https://github.com/other/repo/pull/7'], targetBranch: 'development' }));
  assert.equal(other.results[0].status, 'skipped');
});

test('AI change analysis is off by default: the AI sees code only for conflicts', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  summarizeCalls.length = 0;
  await runMerge(id, 'feature/clean', 'development');
  assert.equal(summarizeCalls.length, 0);
  const on = await srv.call('PUT', `/api/projects/${id}`, { body: { aiChangeAnalysis: true } });
  assert.equal(on.body.project.aiChangeAnalysis, true);
  const readiness = await srv.call('GET', `/api/projects/${id}/merge-readiness`);
  assert.equal(readiness.body.aiChangeAnalysis, true);
  await runMerge(id, 'feature/conflict', 'development');
  assert.deepEqual(summarizeCalls, ['feature/conflict']);
});

// ---------------------------------------------------------------- pull requests only

test('create pull requests: opens them and merges nothing', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const id = await configuredProject(project);
  const before = sh(origin, 'rev-parse', 'development').trim();
  prCalls.length = 0;
  const run = await waitRun(id, await post(id, 'pull-requests', {
    items: [
      { repository: 'app', sourceBranch: 'feature/clean', targetBranch: 'development' },
      { repository: 'app', sourceBranch: 'feature/conflict', targetBranch: 'main' },
    ],
  }));
  // main does not exist on this origin: that row fails, the other opens.
  assert.deepEqual(run.results.map((r: { source: string; status: string }) => `${r.source}:${r.status}`), ['feature/clean:pr_opened', 'feature/conflict:failed']);
  assert.equal(run.kind, 'pull_requests');
  assert.equal(run.status, 'failed');
  assert.deepEqual(prCalls.map((c) => `${c.source}->${c.target}`), ['feature/clean->development']);
  assert.doesNotMatch(prCalls[0].body, /MergeFalcon merges it/);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before, 'nothing pushed');
});

test('create pull requests: validation and GitHub login', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  assert.equal((await post(id, 'pull-requests', { items: [] })).status, 400);
  assert.equal((await post(id, 'pull-requests', { items: [{ repository: 'nope', sourceBranch: 'feature/clean', targetBranch: 'development' }] })).status, 400);
  assert.equal((await post(id, 'pull-requests', { items: [{ repository: 'app', sourceBranch: 'feature/clean', targetBranch: 'release' }] })).status, 400);
  githubSignedIn = false;
  try {
    assert.equal((await post(id, 'pull-requests', { items: [{ repository: 'app', sourceBranch: 'feature/clean', targetBranch: 'development' }] })).status, 412);
  } finally {
    githubSignedIn = true;
  }
});

// ---------------------------------------------------------------- AI review

test('AI review: findings are shown, nothing is merged or pushed', async () => {
  const { project, origin } = makeRepo();
  const id = await configuredProject(project);
  const before = sh(origin, 'rev-parse', 'development').trim();
  reviewCalls.length = 0;
  const run = await waitRun(id, await post(id, 'reviews', { sources: ['feature/clean'], targetBranch: 'development' }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.equal(run.kind, 'review');
  assert.equal(run.results[0].status, 'reviewed');
  assert.equal(run.results[0].review.verdict, 'Request changes');
  assert.equal(run.results[0].review.findings[0].severity, 'High');
  assert.match(reviewCalls[0].diff, /\+new file/, 'the AI gets the diff');
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
});

test('AI review: posts on the open pull request when asked', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  sh(origin, 'update-ref', 'refs/pull/9/head', sh(origin, 'rev-parse', 'feature/clean').trim());
  const id = await configuredProject(project);
  comments.length = 0;
  findCalls.length = 0;

  // By link: the PR number is known.
  const byLink = await waitRun(id, await post(id, 'reviews', { sources: ['https://github.com/acme/shop/pull/9'], targetBranch: 'development', postComment: true }));
  assert.equal(byLink.results[0].reviewPosted, true, JSON.stringify(byLink.steps));
  assert.equal(comments[0].pr, 'acme/shop#9');
  assert.match(comments[0].body, /MergeFalcon AI review: Request changes[\s\S]*Unclear file/);

  // By branch: MergeFalcon looks for the open PR first; none open means it's shown here only.
  openPr = null;
  const noPr = await waitRun(id, await post(id, 'reviews', { sources: ['feature/clean'], targetBranch: 'development', postComment: true }));
  assert.deepEqual(findCalls, ['acme/shop feature/clean->development']);
  assert.equal(noPr.results[0].reviewPosted, undefined);
  assert.ok(noPr.steps.some((s: { message: string }) => /No open pull request/.test(s.message)));
  assert.equal(comments.length, 1);
});

test('AI review needs an AI provider', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  aiMode = 'off';
  try {
    const res = await post(id, 'reviews', { sources: ['feature/clean'], targetBranch: 'development' });
    assert.equal(res.status, 412);
    assert.match(res.body.error, /AI provider/);
  } finally {
    aiMode = 'combine';
  }
});

// ---------------------------------------------------------------- merge safety: human approval, test command, team

const steps = (run: { steps: { level: string; message: string }[] }) => run.steps.map((s) => s.message).join('\n');

test('human approval is the default for new projects', async () => {
  const { project } = makeRepo();
  const created = await srv.call('POST', '/api/projects', { body: { name: 'Fresh', path: project } });
  assert.equal(created.body.project.mergeMode, 'review');
  assert.equal(created.body.project.testCommand, '');
});

test('human approval: an AI-resolved conflict goes to a new branch and pull request, the target is untouched', async () => {
  aiMode = 'combine';
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project, 'review');
  await srv.call('PUT', `/api/projects/${id}`, { body: { team: [{ name: 'Asha', role: 'Developer', github: 'asha-dev' }, { name: 'Ceo', role: 'CEO', github: 'the-ceo' }] } });
  prCalls.length = 0;
  const run = await runMerge(id, 'feature/conflict', 'development');
  assert.equal(run.status, 'succeeded', steps(run));
  const r = run.results[0];
  assert.equal(r.status, 'awaiting_review');
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before, 'development was not pushed');
  assert.match(r.resolutionBranch, /^mergefalcon\/development-from-feature-conflict-/);
  const resolved = sh(origin, 'show', `${r.resolutionBranch}:config.js`);
  assert.match(resolved, /fromDev/);
  assert.match(resolved, /fromFeature/);
  // First the original PR, then the resolution PR from the new branch.
  assert.deepEqual(prCalls.map((c) => c.source), ['feature/conflict', r.resolutionBranch]);
  assert.match(prCalls[1].body, /Review the resolutions before merging[\s\S]*config\.js/);
  assert.match(prCalls[1].body, /@asha-dev/, 'developers are asked to review');
  assert.doesNotMatch(prCalls[1].body, /@the-ceo/, 'only reviewing roles are mentioned');
  assert.ok(r.resolutionPrNumber);
});

test('human approval: a clean merge pushes nothing and waits on the pull request', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project, 'review');
  prCalls.length = 0;
  const run = await runMerge(id, 'feature/clean', 'development');
  assert.equal(run.status, 'succeeded', steps(run));
  assert.equal(run.results[0].status, 'awaiting_review');
  assert.equal(run.results[0].resolutionBranch, undefined);
  assert.equal(prCalls.length, 1);
  assert.doesNotMatch(prCalls[0].body, /merging it now/i);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
});

test('Unfamiliar stack: direct push is turned off and a person must approve', async () => {
  const { project, origin } = makeRepo();
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project, 'direct');
  await srv.call('PUT', `/api/projects/${id}`, { body: { familiarity: 'Unfamiliar' } });
  const ready = await srv.call('GET', `/api/projects/${id}/merge-readiness`);
  assert.equal(ready.body.mergeMode, 'review');
  const run = await runMerge(id, 'feature/clean', 'development');
  assert.equal(run.results[0].status, 'awaiting_review', steps(run));
  assert.match(steps(run), /direct pushes are turned off/);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);
});

test('test command: a failing command pushes nothing; a passing one lets the merge through', async () => {
  const { project, origin } = makeRepo();
  const before = sh(origin, 'rev-parse', 'development').trim();
  const id = await configuredProject(project, 'direct');
  await srv.call('PUT', `/api/projects/${id}`, { body: { testCommand: 'test -f extra.txt && echo checking && exit 3' } });
  const failed = await runMerge(id, 'feature/clean', 'development');
  assert.equal(failed.status, 'failed');
  assert.match(failed.results[0].error, /test command failed on the merged result \(exit 3\)\. Nothing was pushed/);
  assert.match(steps(failed), /checking/);
  assert.equal(sh(origin, 'rev-parse', 'development').trim(), before);

  await srv.call('PUT', `/api/projects/${id}`, { body: { testCommand: 'test -f extra.txt' } });
  const ok = await runMerge(id, 'feature/clean', 'development');
  assert.equal(ok.status, 'succeeded', steps(ok));
  assert.match(steps(ok), /Test command passed/);
  assert.equal(originFile(origin, 'development', 'extra.txt'), 'new file\n');
});

test('settings validation: merge mode, test command and GitHub usernames', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  const put = (body: unknown) => srv.call('PUT', `/api/projects/${id}`, { body });
  assert.equal((await put({ mergeMode: 'yolo' })).status, 400);
  assert.equal((await put({ testCommand: 'npm test\nrm -rf /' })).status, 400);
  assert.equal((await put({ team: [{ name: 'A', role: 'QA', github: 'bad name!' }] })).status, 400);
  const ok = await put({ team: [{ name: 'A', role: 'QA', github: '@good-name' }] });
  assert.equal(ok.body.project.team[0].github, 'good-name');
});

test('team is optional: a project without members is configured', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  const res = await srv.call('PUT', `/api/projects/${id}`, { body: { team: [] } });
  assert.deepEqual(res.body.project.missing, []);
});

// ---------------------------------------------------------------- open pull requests, clean-up, validation

test('open pull requests are listed per GitHub repository for the picker', async () => {
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const id = await configuredProject(project);
  const res = await srv.call('GET', `/api/projects/${id}/open-pull-requests?target=development`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.pullRequests.map((p: { url: string; repository: string }) => [p.url, p.repository]), [
    ['https://github.com/acme/shop/pull/7', 'app'],
    ['https://github.com/acme/shop/pull/9', 'app'],
  ]);
  githubSignedIn = false;
  try {
    assert.equal((await srv.call('GET', `/api/projects/${id}/open-pull-requests`)).status, 412);
  } finally {
    githubSignedIn = true;
  }
});

test('clean up: only merged mergefalcon/* branches are deleted, after a preview', async () => {
  aiMode = 'combine';
  const { project, origin, clone } = makeRepo();
  pretendGithubOrigin(clone, origin);
  const id = await configuredProject(project, 'review');
  const run = await runMerge(id, 'feature/conflict', 'development');
  const branch = run.results[0].resolutionBranch as string;
  assert.ok(branch);
  // A second, unmerged MergeFalcon branch, and a normal branch that must never be touched.
  sh(origin, 'branch', 'mergefalcon/pending-one', 'feature/clean');
  const cleanBefore = sh(origin, 'rev-parse', 'feature/clean').trim();

  let preview = await srv.call('POST', `/api/projects/${id}/cleanup-branches`, { body: { dryRun: true } });
  assert.deepEqual(preview.body.results[0].merged, []);
  assert.deepEqual(preview.body.results[0].kept.sort(), [branch, 'mergefalcon/pending-one'].sort());

  // A person merges the resolution pull request on GitHub: development now contains the branch.
  sh(origin, 'update-ref', 'refs/heads/development', branch);
  preview = await srv.call('POST', `/api/projects/${id}/cleanup-branches`, { body: { dryRun: true } });
  assert.deepEqual(preview.body.results[0].merged, [branch]);
  assert.ok(sh(origin, 'branch', '--list', branch).trim(), 'a preview deletes nothing');

  const done = await srv.call('POST', `/api/projects/${id}/cleanup-branches`, { body: { dryRun: false } });
  assert.deepEqual(done.body.results[0].deleted, [branch]);
  assert.equal(sh(origin, 'branch', '--list', branch).trim(), '');
  assert.ok(sh(origin, 'branch', '--list', 'mergefalcon/pending-one').trim(), 'unmerged MergeFalcon branch kept');
  assert.equal(sh(origin, 'rev-parse', 'feature/clean').trim(), cleanBefore, 'other branches untouched');
});

test('validation checks Python, shell and YAML syntax when the tool is installed', async () => {
  const dir = fs.mkdtempSync(path.join(work, 'validate-'));
  const check = async (file: string, content: string) => {
    fs.writeFileSync(path.join(dir, file), content);
    return validateResolvedFile(dir, file, content);
  };
  assert.equal(await check('ok.py', 'def f(x):\n    return x + 1\n'), null);
  assert.match((await check('bad.py', 'def f(x)\n    return x\n')) ?? '', /Python syntax error/);
  assert.equal(await check('ok.sh', 'if [ -f x ]; then echo y; fi\n'), null);
  assert.match((await check('bad.sh', 'if [ -f x ]; then echo y\n')) ?? '', /Shell syntax error/);
  assert.equal(await check('ok.yml', 'a: 1\nlist:\n  - b\n'), null);
  assert.match((await check('bad.yml', 'a: [1, 2\nb: 3\n')) ?? '', /YAML syntax error/);
  assert.equal(await check('notes.unknown', 'anything <goes>'), null);
});

// ---------------------------------------------------------------- untrusted pull requests

test('security: git hooks that come from the merged branch never run', async () => {
  const { project, origin, clone } = makeRepo();
  const ran = path.join(path.dirname(project), 'hook-ran');
  sh(clone, 'stash', '-u', '-q');
  sh(clone, 'checkout', '-q', 'development');
  sh(clone, 'checkout', '-q', '-b', 'feature/hooks');
  fs.mkdirSync(path.join(clone, '.hooks'));
  for (const hook of ['post-checkout', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'pre-commit', 'pre-push']) {
    fs.writeFileSync(path.join(clone, '.hooks', hook), `#!/bin/sh\necho ${hook} >> "${ran}"\n`, { mode: 0o755 });
  }
  sh(clone, 'add', '.hooks');
  sh(clone, 'commit', '-q', '-m', 'hooks');
  sh(clone, 'push', '-q', 'origin', 'feature/hooks');
  sh(clone, 'config', 'core.hooksPath', '.hooks');

  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/hooks', 'development');
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
  assert.match(originFile(origin, 'development', '.hooks/pre-push'), /pre-push/);
  assert.equal(fs.existsSync(ran), false, 'no hook ran');
});

test('security: a conflicting symbolic link is refused, and the file it points to is not read or changed', async () => {
  const { project, clone } = makeRepo();
  const outside = path.join(path.dirname(project), 'outside.txt');
  fs.writeFileSync(outside, 'private\n');
  sh(clone, 'stash', '-u', '-q');
  const link = (branch: string, from: string, to: string) => {
    sh(clone, 'checkout', '-q', '-B', branch, from);
    fs.rmSync(path.join(clone, 'link'), { force: true });
    fs.symlinkSync(to, path.join(clone, 'link'));
    sh(clone, 'add', 'link');
    sh(clone, 'commit', '-q', '-m', `link in ${branch}`);
    sh(clone, 'push', '-q', 'origin', branch);
  };
  link('feature/link', 'development', 'notes.txt');
  link('development', 'development', outside);

  aiCalls.length = 0;
  const id = await configuredProject(project);
  const run = await runMerge(id, 'feature/link', 'development');
  assert.equal(run.status, 'failed');
  assert.match(run.results[0].error, /symbolic link/);
  assert.deepEqual(aiCalls, []);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'private\n');
});

test('security: a masked secret is never written into the merged file', async () => {
  const { project, origin } = makeRepo();
  const id = await configuredProject(project);
  const before = originFile(origin, 'development', 'config.js');
  aiMode = 'masked';
  const run = await runMerge(id, 'feature/conflict', 'development');
  aiMode = 'combine';
  assert.equal(run.status, 'failed');
  assert.match(run.results[0].error, /hidden from the AI/);
  assert.equal(originFile(origin, 'development', 'config.js'), before);
});

test('security: the test command cannot read the key that encrypts saved secrets', async () => {
  const { project } = makeRepo();
  const id = await configuredProject(project);
  await srv.call('PUT', `/api/projects/${id}`, { body: { testCommand: 'test -z "$CONFIG_ENCRYPTION_KEY"' } });
  const run = await runMerge(id, 'feature/clean', 'development');
  assert.equal(run.status, 'succeeded', JSON.stringify(run.steps));
});

test('security: the YAML check never builds the objects a file asks for', async (t) => {
  try {
    execFileSync('ruby', ['-v']);
  } catch {
    return t.skip('ruby is not installed');
  }
  const dir = fs.mkdtempSync(path.join(work, 'yaml-'));
  // Building this Range raises "bad value for range"; only parsing it is fine.
  const content = "a: !ruby/range\n  begin: 1\n  end: x\n  excl: false\n";
  fs.writeFileSync(path.join(dir, 'a.yml'), content);
  assert.equal(await validateResolvedFile(dir, 'a.yml', content), null);
});

test('security: credentials in a remote URL are not shown', async () => {
  assert.equal(stripUrlCredentials('fatal: https://me:secret@github.com/a/b.git/ not found'), 'fatal: https://github.com/a/b.git/ not found');
  assert.equal(stripUrlCredentials('git@github.com:a/b.git'), 'git@github.com:a/b.git');
  const { project, clone } = makeRepo();
  sh(clone, 'remote', 'set-url', 'origin', 'https://me:secret@github.com/a/b.git');
  const id = (await srv.call('POST', '/api/projects', { body: { name: 'Token', path: project } })).body.project.id;
  const repos = await srv.call('GET', `/api/projects/${id}/repositories`);
  assert.equal(repos.body.repositories[0].remoteUrl, 'https://github.com/a/b.git');
});

test('security: GitHub, AWS and AI keys are masked before the AI sees them', async () => {
  const { redactSecrets } = await import('../server/projectRoutes.ts');
  const secrets = [`github_pat_${'A1b2_'.repeat(8)}Z`, `ghp_${'a1B2'.repeat(9)}`, `AKIA${'A1B2'.repeat(4)}`, `AIza${'a1B2'.repeat(9)}`];
  for (const s of secrets) assert.equal(redactSecrets(`key = "${s}"`).includes(s), false, s.slice(0, 11));
});
