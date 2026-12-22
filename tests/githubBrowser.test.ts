/**
 * The Playwright GitHub window, against a small fake GitHub on 127.0.0.1 (no real account, no
 * network). Real Chromium, headless. Skipped when the browser isn't installed (npm run setup:browser).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { prepareTestEnv } from './helpers.ts';

const dataDir = prepareTestEnv();
process.env['MERGEFALCON_BROWSER_HEADLESS'] = 'true';

const { chromium } = await import('playwright');
const browserInstalled = fs.existsSync(chromium.executablePath());

const state = { merged: false, prsCreated: 0, loggedOut: false, comments: [] as string[], lastCompare: null as null | { title: string; body: string } };

function page(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`;
}

/** Just enough of github.com for MergeFalcon: login, compare, pull request, logout. */
const fake = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const signedIn = /(?:^|;\s*)logged_in=yes/.test(req.headers.cookie ?? '');
  const html = (body: string, status = 200) => {
    res.writeHead(status, { 'content-type': 'text/html' });
    res.end(page(body));
  };
  const redirect = (to: string, cookies: string[] = []) => {
    res.writeHead(302, { location: to, 'set-cookie': cookies });
    res.end();
  };

  if (url.pathname === '/login') {
    // The "user" signs in by themselves after a moment.
    return html(`<form method="post" action="/session"><button>Sign in</button></form>
      <script>setTimeout(() => document.forms[0].submit(), 400)</script>`);
  }
  if (url.pathname === '/session' && req.method === 'POST') {
    return redirect('/', ['logged_in=yes; Path=/; Max-Age=31536000', 'dotcom_user=octocat; Path=/; Max-Age=31536000']);
  }
  if (url.pathname === '/logout' && req.method === 'GET') {
    return html(`<form method="post" action="/logout"><button type="submit">Sign out</button></form>`);
  }
  if (url.pathname === '/logout' && req.method === 'POST') {
    state.loggedOut = true;
    return redirect('/', ['logged_in=no; Path=/; Max-Age=0', 'dotcom_user=; Path=/; Max-Age=0']);
  }
  if (url.pathname === '/') return html('<h1>Home</h1>');

  const compare = url.pathname.match(/^\/acme\/(\w+)\/compare\/(.+)$/);
  if (compare) {
    if (!signedIn) return redirect('/login');
    const [, repo] = compare;
    if (repo === 'existing') return html(`<a href="/acme/existing/pull/3">View pull request</a>`);
    if (repo === 'manual') {
      // The button text changed: MergeFalcon can't find it, the "user" clicks the new one.
      return html(`<form method="post" action="/acme/manual/pulls"><button>Open a PR now</button></form>
        <script>setTimeout(() => document.forms[0].submit(), 1500)</script>`);
    }
    if (url.searchParams.has('title')) {
      // Recorded (not asserted here: a throw would leave the request hanging) and checked in the test.
      state.lastCompare = { title: url.searchParams.get('title') ?? '', body: url.searchParams.get('body') ?? '' };
    }
    return html(`<form method="post" action="/acme/${repo}/pulls"><button type="submit">Create pull request</button></form>`);
  }
  const create = url.pathname.match(/^\/acme\/(\w+)\/pulls$/);
  if (create && req.method === 'POST') {
    state.prsCreated++;
    return redirect(`/acme/${create[1]}/pull/${create[1] === 'manual' ? 9 : 7}`);
  }
  const comment = url.pathname.match(/^\/acme\/(\w+)\/pull\/(\d+)\/comment$/);
  if (comment && req.method === 'POST') {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      state.comments.push(new URLSearchParams(data).get('comment[body]') ?? '');
      redirect(`/acme/${comment[1]}/pull/${comment[2]}`);
    });
    return;
  }
  const pull = url.pathname.match(/^\/acme\/(\w+)\/pull\/(\d+)$/);
  if (pull) {
    return html(`<span class="State ${state.merged ? 'State--merged' : 'State--open'}">PR</span>
      <form method="post" action="/acme/${pull[1]}/pull/${pull[2]}/comment"><textarea name="comment[body]"></textarea><button type="submit">Comment</button></form>`);
  }
  html('not found', 404);
});

let gb: typeof import('../server/githubBrowser.ts');
const logs: string[] = [];
const log = (_level: string, message: string) => void logs.push(message);
const params = (repo: string) => ({
  owner: 'acme',
  repo,
  source: 'feature',
  target: 'development',
  title: 'Merge feature into development',
  body: 'Opened by MergeFalcon.\n\n### Change analysis\n\nAdds a feature.',
  log,
});

async function waitForState(want: string) {
  for (let i = 0; i < 100; i++) {
    if (gb.githubLoginStatus().state === want) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`login state never became ${want}: ${JSON.stringify(gb.githubLoginStatus())}`);
}

before(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  process.env['MERGEFALCON_GITHUB_WEB_URL'] = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  gb = await import('../server/githubBrowser.ts');
});
after(() => {
  fake.close();
});

test('visible and hidden runs use the same full browser build (else the login is wiped)', () => {
  const visible = gb.browserLaunchOptions(true);
  const hidden = gb.browserLaunchOptions(false);
  assert.equal(visible.channel, 'chromium');
  assert.equal(hidden.channel, 'chromium');
});

test('GitHub login: signed out, sign in once, remembered', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  assert.equal(gb.githubLoginStatus().state, 'signed_out');
  await assert.rejects(gb.ensurePullRequest(params('shop')), /Sign in to GitHub/);

  gb.startGithubLogin();
  assert.equal(gb.githubLoginStatus().state, 'waiting_for_login');
  await waitForState('signed_in');
  assert.equal(gb.githubLoginStatus().username, 'octocat');
  assert.ok(fs.existsSync(path.join(dataDir, 'github-browser')), 'session saved in the data folder');
});

test('creates the pull request by clicking the button, then reports merged', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  const pr = await gb.ensurePullRequest(params('shop'));
  assert.deepEqual({ number: pr.number, created: pr.created }, { number: 7, created: true });
  assert.match(pr.url, /\/acme\/shop\/pull\/7$/);
  assert.equal(state.prsCreated, 1);
  assert.equal(state.lastCompare?.title, 'Merge feature into development');
  assert.match(state.lastCompare?.body ?? '', /Change analysis/);

  assert.equal(await gb.isPullRequestMerged('acme', 'shop', 7), false);
  state.merged = true;
  assert.equal(await gb.isPullRequestMerged('acme', 'shop', 7), true);
});

test('reuses an open pull request instead of creating another', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  const before = state.prsCreated;
  const pr = await gb.ensurePullRequest(params('existing'));
  assert.deepEqual({ number: pr.number, created: pr.created }, { number: 3, created: false });
  assert.equal(state.prsCreated, before);
});

test('when the button cannot be found, it waits for the user to create the PR', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  logs.length = 0;
  const pr = await gb.ensurePullRequest(params('manual'));
  assert.equal(pr.number, 9);
  assert.ok(logs.some((l) => /Click it in the MergeFalcon GitHub window/.test(l)), logs.join('\n'));
});

test('finds the open pull request without creating one', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  const before = state.prsCreated;
  assert.deepEqual(await gb.findOpenPullRequest('acme', 'existing', 'feature', 'development'), {
    number: 3,
    url: `${process.env['MERGEFALCON_GITHUB_WEB_URL']}/acme/existing/pull/3`,
  });
  assert.equal(await gb.findOpenPullRequest('acme', 'shop', 'feature', 'development'), null);
  assert.equal(state.prsCreated, before);
});

test('posts a review comment on a pull request', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  assert.equal(await gb.commentOnPullRequest('acme', 'shop', 7, '## MergeFalcon AI review: Approve\n\nLooks good.'), true);
  // Browsers send form line breaks as CRLF.
  assert.deepEqual(state.comments.map((c) => c.replace(/\r\n/g, '\n')), ['## MergeFalcon AI review: Approve\n\nLooks good.']);
});

test('sign out ends the GitHub session and deletes the saved profile', { skip: !browserInstalled && 'run npm run setup:browser' }, async () => {
  await gb.githubLogout();
  assert.equal(state.loggedOut, true, 'signed out on GitHub too');
  assert.equal(gb.githubLoginStatus().state, 'signed_out');
  assert.equal(fs.existsSync(path.join(dataDir, 'github-browser')), false);
});
