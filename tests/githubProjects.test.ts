/**
 * Projects made of GitHub repositories, and the three actions (create, merge, create and merge)
 * against a GitHub in memory. Nothing reaches the real GitHub.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { GithubApi } from '../server/githubRuns.ts';
import { sampleGithub, samplePull, sampleRepo, type SamplePull, type SampleRepo } from '../scripts/demo/sampleGithub.ts';
import { prepareTestEnv, startTestServerFromApp, type TestServer } from './helpers.ts';

prepareTestEnv();
process.env['MERGEFALCON_POLL_MS'] = '2';

const SHOP = 'acme/shop';
let srv: TestServer;
let shop: SampleRepo;
let other: SampleRepo;
let signedIn = true;
let id = '';
let real: GithubApi;
let overrides: Partial<GithubApi> = {};
const github = new Proxy({} as GithubApi, { get: (_t, key: keyof GithubApi) => overrides[key] ?? real[key] });

const pr = (number: number, source: string, extra: Partial<SamplePull> = {}) => samplePull(SHOP, { number, source, target: 'development', files: [`${source}.js`], ...extra });

before(async () => {
  const { createApp } = await import('../server.ts');
  srv = await startTestServerFromApp(await createApp({ frontend: false, projectDeps: { github, githubSignedIn: () => signedIn } }));
});
after(() => srv.close());

beforeEach(async () => {
  signedIn = true;
  overrides = {};
  shop = sampleRepo(SHOP, { development: [], main: [], one: ['a.js'], two: ['b.js'], three: ['a.js'], empty: [] });
  other = sampleRepo('acme/web', { development: [], main: [], one: ['w.js'] });
  real = sampleGithub(0, [shop, other]);
  id = (await srv.call('POST', '/api/projects', { body: { name: 'Shop' } })).body.project.id;
  const saved = await srv.call('PUT', `/api/projects/${id}`, {
    body: { repositories: [SHOP, 'acme/web'], branches: ['development', 'main'] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.project.missing, []);
});

async function start(route: string, body: unknown) {
  const res = await srv.call('POST', `/api/projects/${id}/${route}`, { body });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return res.body.run.id as string;
}
async function finished(runId: string) {
  for (let i = 0; i < 500; i++) {
    const { run } = (await srv.call('GET', `/api/projects/${id}/merges/${runId}`)).body;
    if (run.status !== 'running') return run;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the run did not finish');
}
const go = async (route: string, body: unknown) => finished(await start(route, body));
const merge = (...numbers: number[]) => go('merges', { items: numbers.map((number) => ({ repository: SHOP, number, targetBranch: 'development' })) });
const row = (sourceBranch: string, repository = SHOP, targetBranch = 'development') => ({ repository, sourceBranch, targetBranch });
const statuses = (run: any) => run.results.map((r: any) => r.status);

test('a project needs only repositories and environments, and only ones the account can open', async () => {
  const p = (await srv.call('POST', '/api/projects', { body: { name: 'New' } })).body.project;
  assert.deepEqual(p.missing, ['At least one repository', 'At least one environment branch']);
  const put = (repositories: unknown) => srv.call('PUT', `/api/projects/${p.id}`, { body: { repositories } });
  assert.match((await put(['acme/secret'])).body.error, /can't open acme\/secret/);
  for (const bad of ['shop', '../x', 'a/b/c', 'acme/..', 'acme/x?y=1']) assert.match((await put([bad])).body.error, /not a GitHub repository/, bad);
  assert.deepEqual((await put(['ACME/Shop', 'acme/shop'])).body.project.repositories, [SHOP], 'saved once, as GitHub writes it');
  signedIn = false;
  assert.equal((await put([SHOP, 'acme/web'])).status, 412);
  assert.equal((await put([SHOP])).status, 200, 'known repositories need no new check');
});

test('repositories, branches and open pull requests come from GitHub; one failing repository does not hide the rest', async () => {
  shop.pulls.push(pr(1, 'one'), pr(2, 'two', { target: 'release' }));
  assert.deepEqual((await srv.call('GET', '/api/github/repositories')).body.repositories.map((r: any) => r.fullName), [SHOP, 'acme/web']);
  overrides.listBranches = async (repo) => (repo === SHOP ? real.listBranches(repo) : Promise.reject(new Error('GitHub is down')));
  const b = (await srv.call('GET', `/api/projects/${id}/branches`)).body;
  assert.ok(b.byRepository[SHOP].includes('one'));
  assert.deepEqual(b.errors, ['acme/web: GitHub is down']);
  const open = (await srv.call('GET', `/api/projects/${id}/open-pull-requests`)).body;
  assert.deepEqual([open.pullRequests.map((x: any) => x.number), open.elsewhere], [[1], 1]);
});

test('create: opens one per row, reuses an open one, skips what has nothing new, and merges nothing', async () => {
  shop.pulls.push(pr(5, 'two'));
  const run = await go('pull-requests', { items: [row('one'), row('two'), row('empty'), row('missing'), row('one', 'acme/web', 'main')] });
  assert.deepEqual(statuses(run), ['pr_opened', 'pr_opened', 'up_to_date', 'failed', 'pr_opened']);
  assert.equal(run.results[1].prNumber, 5);
  assert.match(run.results[3].error, /missing or development does not exist/);
  assert.deepEqual([run.kind, run.status], ['pull_requests', 'failed']);
  assert.ok(shop.pulls.every((p) => !p.merged));
  assert.match(shop.pulls[1].body!, /1 commit/);
  assert.doesNotMatch(shop.pulls[1].body! + shop.pulls[1].title, /MergeFalcon/i, 'the pull request does not name the tool');
});

test('merge: one with conflicts is skipped and named, the rest still merge', async () => {
  shop.pulls.push(pr(1, 'one', { files: ['a.js'] }), pr(2, 'three', { files: ['a.js'] }), pr(3, 'two'));
  const run = await merge(1, 2, 3);
  assert.deepEqual(statuses(run), ['merged', 'conflict', 'merged'], 'the first merge causes the conflict of the second');
  assert.match(run.results[1].error, /has conflicts with development. Please resolve them on your own/);
  assert.equal(run.results[1].prUrl, 'https://github.com/acme/shop/pull/2');
  assert.deepEqual([run.kind, run.status, run.targetBranch], ['merge_prs', 'failed', 'development']);
  assert.equal(shop.pulls[1].merged, undefined);
});

test('merge: GitHub rules are respected and explained', async () => {
  shop.pulls.push(
    pr(1, 'a', { state: 'blocked', review: 'required' }),
    pr(2, 'b', { state: 'blocked', review: 'changes_requested' }),
    pr(3, 'c', { state: 'unstable', checks: 'failed' }),
    pr(4, 'd', { draft: true, state: 'draft' }),
    pr(5, 'e', { state: 'behind' }),
    pr(6, 'f', { state: 'blocked', checks: 'passed' }),
    pr(7, 'g', { closed: true }),
    pr(8, 'h', { target: 'main' }),
    pr(9, 'i', { undecided: 999 }),
    pr(10, 'j', { merged: true })
  );
  const run = await merge(1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
  const expected = [/approving review/, /asked for changes/, /checks failed/, /draft/, /behind development/, /rules of development/, /is closed/, /now merges into main/, /still checking/];
  expected.forEach((re, i) => assert.match(run.results[i].error, re));
  assert.deepEqual(statuses(run), ['blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'failed', 'failed', 'blocked', 'merged']);
  assert.ok(shop.pulls.slice(0, 9).every((p) => !p.merged));
});

test('merge: waits for running checks, and tries again when GitHub was not ready', async () => {
  shop.pulls.push(pr(1, 'one', { state: 'unstable', checks: 'running' }));
  let asked = 0;
  let tries = 0;
  overrides.readChecks = async () => ({ checks: ++asked < 3 ? 'running' : 'passed', review: 'ok' });
  overrides.mergePullRequest = async (...a) => (++tries === 1 ? { refused: 'Base branch was modified' } : real.mergePullRequest(...a));
  assert.deepEqual(statuses(await merge(1)), ['merged']);
  assert.equal(tries, 2);
  shop.pulls.push(pr(2, 'two'));
  overrides.mergePullRequest = async () => ({ refused: 'Merges are frozen' });
  const run = await merge(2);
  assert.deepEqual([run.results[0].status, /Merges are frozen/.test(run.results[0].error)], ['blocked', true]);
});

test('merge: no write access is said plainly, and the allowed merge method is used', async () => {
  shop.pulls.push(pr(1, 'one'));
  shop.info.canPush = false;
  assert.match((await merge(1)).results[0].error, /no write access/);
  shop.info.canPush = true;
  shop.info.mergeMethods = ['squash'];
  let used = '';
  overrides.mergePullRequest = async (repo, n, method, sha) => ((used = `${method} ${sha}`), real.mergePullRequest(repo, n, method, sha));
  await merge(1);
  assert.equal(used, 'squash sha1');
});

test('create and merge: each branch gets a pull request and is merged before the next', async () => {
  const run = await go('pull-requests', { merge: true, items: [row('one'), row('three'), row('two'), row('empty')] });
  assert.equal(run.kind, 'create_merge');
  assert.deepEqual(statuses(run), ['merged', 'conflict', 'merged', 'up_to_date']);
  assert.deepEqual(shop.pulls.map((p) => [p.source, Boolean(p.merged)]), [['one', true], ['three', false], ['two', true]], 'the conflicting one stays open');
});

test('create and merge: required checks that show up late do not count as a refusal', async () => {
  let reads = 0;
  overrides.readPullRequest = async (repo, n) => ({ ...(await real.readPullRequest(repo, n)), mergeable: true, state: ++reads < 6 ? 'blocked' : 'clean' });
  assert.deepEqual(statuses(await go('pull-requests', { merge: true, items: [row('one')] })), ['merged']);
});

test('cancel stops before the next merge', async () => {
  shop.pulls.push(pr(1, 'one', { state: 'unstable', checks: 'running' }), pr(2, 'two'));
  const runId = await start('merges', { items: [1, 2].map((number) => ({ repository: SHOP, number, targetBranch: 'development' })) });
  assert.equal((await srv.call('POST', `/api/projects/${id}/merges`, { body: { items: [{ repository: SHOP, number: 2, targetBranch: 'development' }] } })).status, 409, 'one run at a time');
  await srv.call('POST', `/api/projects/${id}/merges/${runId}/cancel`);
  const run = await finished(runId);
  assert.deepEqual([run.cancelled, run.results.length], [true, 1]);
  assert.ok(shop.pulls.every((p) => !p.merged));
});

test('bad requests are refused before anything starts', async () => {
  const post = async (route: string, items: unknown) => (await srv.call('POST', `/api/projects/${id}/${route}`, { body: { items } })).body.error;
  assert.match(await post('merges', []), /at least one/);
  assert.match(await post('merges', [{ repository: 'acme/else', number: 1, targetBranch: 'development' }]), /this project's|project's repositories/);
  assert.match(await post('merges', [{ repository: SHOP, number: '1/../2', targetBranch: 'development' }]), /not a pull request number/);
  assert.match(await post('merges', [{ repository: SHOP, number: 1, targetBranch: 'release' }]), /environment branches/);
  assert.match(await post('pull-requests', [row('--force')]), /not a valid source/);
  assert.match(await post('pull-requests', [row('main', SHOP, 'main')]), /are both/);
  assert.match(await post('pull-requests', [row('one'), row('one')]), /twice/);
  signedIn = false;
  assert.match(await post('pull-requests', [row('one')]), /Connect GitHub first/);
});

test('a stand-in sign-in is marked as demo, so nobody takes it for a real one', async () => {
  for (const route of ['/api/github-login', '/api/github-status']) assert.equal((await srv.call('GET', route)).body.demo, true, route);
  assert.equal((await srv.call('POST', '/api/github-logout')).status, 409);
});

test('conflicts: named for each repository, and one that cannot be read does not hide the rest', async () => {
  shop.pulls.push(pr(1, 'one', { files: ['a.js'] }), pr(2, 'two', { files: ['b.js'] }));
  shop.changed['development'] = ['a.js'];
  const read = async () => (await srv.call('GET', `/api/projects/${id}/conflicts`)).body;
  assert.deepEqual(await read(), { conflicts: ['acme/shop#1'], undecided: false });
  overrides.listConflicts = async (repo) => {
    if (repo !== SHOP) throw new Error('GitHub is down');
    return { conflicting: [1], undecided: true };
  };
  assert.deepEqual(await read(), { conflicts: ['acme/shop#1'], undecided: true });
});

test('nothing starts before the project is set up', async () => {
  const p = (await srv.call('POST', '/api/projects', { body: { name: 'New' } })).body.project;
  await srv.call('PUT', `/api/projects/${p.id}`, { body: { branches: ['development'] } });
  const ready = (await srv.call('GET', `/api/projects/${p.id}/merge-readiness`)).body;
  assert.deepEqual([ready.missing, ready.github.signedIn, ready.running], [['At least one repository'], true, false]);
  const res = await srv.call('POST', `/api/projects/${p.id}/merges`, { body: { items: [{ repository: SHOP, number: 1, targetBranch: 'development' }] } });
  assert.equal(res.status, 400);
});

test('a database of an earlier version opens: nothing in it is lost, and what this version cannot show is left out', async () => {
  const { getAppDb } = await import('../server/appStore.ts');
  const { getProject, saveProject } = await import('../server/projectStore.ts');
  const db = getAppDb();
  const now = new Date().toISOString();
  const add = db.prepare('INSERT INTO projects (id, name, path, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  add.run('old', 'Old', '', JSON.stringify({ branches: ['main'], repositories: [SHOP], team: [{ name: 'Priya' }], description: 'Rules' }), now, now);
  add.run('folder', 'Folder', '/code/app', JSON.stringify({ branches: ['main'], repositories: ['apps/web'] }), now, now);
  for (const kind of ['review', 'merge', 'pull_requests']) {
    db.prepare('INSERT INTO merge_runs VALUES (?, ?, ?, ?)').run(`run-${kind}`, 'old', JSON.stringify({ id: `run-${kind}`, projectId: 'old', kind, status: 'succeeded', sources: [], results: [], steps: [], conflicts: [] }), now);
  }
  assert.deepEqual(getProject('old')!.repositories, [SHOP]);
  assert.deepEqual(getProject('folder')!.repositories, [], 'a folder path is not a GitHub repository');
  assert.deepEqual((await srv.call('GET', '/api/projects/old/merges')).body.runs.map((r: any) => r.kind), ['pull_requests']);
  saveProject({ ...getProject('old')!, branches: ['main', 'staging'] });
  const saved = JSON.parse((db.prepare("SELECT data_json FROM projects WHERE id = 'old'").get() as any).data_json);
  assert.deepEqual([saved.branches, saved.team, saved.description], [['main', 'staging'], [{ name: 'Priya' }], 'Rules']);
  assert.equal((db.prepare("SELECT count(*) n FROM merge_runs WHERE project_id = 'old'").get() as any).n, 3);
});
