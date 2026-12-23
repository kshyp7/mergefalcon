/**
 * GitHub through a real browser (Playwright), instead of a token.
 *
 * MergeFalcon keeps its own Chromium profile in data/github-browser/. The user signs in to GitHub
 * in that window themselves (password and 2FA never pass through MergeFalcon), and the session is
 * remembered for next time. For each merge, MergeFalcon opens GitHub's compare page in a new tab of
 * that window, fills in the title and description, and clicks "Create pull request". If it cannot
 * find the button it leaves the tab open and waits for the user to click it.
 *
 * Only one browser runs at a time: every use goes through `withContext`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { DATA_DIR } from './appStore.ts';
import type { OpenPullRequest } from './gitMerge.ts';

const PROFILE_DIR = path.join(DATA_DIR, 'github-browser');
const SESSION_FILE = path.join(DATA_DIR, 'github-session.json');
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const MANUAL_CLICK_TIMEOUT_MS = 10 * 60_000;
const MAX_BODY_CHARS = 4000;

/** github.com, or a fake GitHub in tests. */
function webBase(): string {
  return (process.env['MERGEFALCON_GITHUB_WEB_URL'] || 'https://github.com').replace(/\/+$/, '');
}

function headless(): boolean {
  return process.env['MERGEFALCON_BROWSER_HEADLESS'] === 'true';
}

export type GithubLoginState = 'signed_out' | 'waiting_for_login' | 'signed_in';

export interface GithubLoginStatus {
  state: GithubLoginState;
  username: string | null;
  error: string | null;
}

interface SavedSession {
  username: string;
  signedInAt: string;
}

let loginState: GithubLoginState | null = null;
let lastError: string | null = null;
let cancelLogin: (() => void) | null = null;
let queue: Promise<unknown> = Promise.resolve();
let busy = false;

function readSession(): SavedSession | null {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8')) as SavedSession;
  } catch {
    return null;
  }
}

function writeSession(s: SavedSession | null): void {
  if (s) fs.writeFileSync(SESSION_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
  else fs.rmSync(SESSION_FILE, { force: true });
}

export function githubLoginStatus(): GithubLoginStatus {
  const saved = readSession();
  const state: GithubLoginState =
    loginState === 'waiting_for_login' ? 'waiting_for_login' : saved && fs.existsSync(PROFILE_DIR) ? 'signed_in' : 'signed_out';
  return { state, username: state === 'signed_in' ? saved?.username ?? null : null, error: lastError };
}

export function isGithubSignedIn(): boolean {
  return githubLoginStatus().state === 'signed_in';
}

export function isGithubBrowserBusy(): boolean {
  return busy;
}

function friendlyLaunchError(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/Executable doesn't exist|playwright install/i.test(msg)) {
    return new Error('The MergeFalcon browser is not installed yet. Run "npm run setup:browser" in the MergeFalcon folder, then try again.');
  }
  if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(msg)) {
    return new Error('The MergeFalcon GitHub window is already open. Close it and try again.');
  }
  return e instanceof Error ? e : new Error(msg);
}

/**
 * Visible and hidden runs must use the same browser build. Playwright's default hidden mode uses
 * a separate "headless shell" build that cannot read cookies saved by the full browser and wipes
 * them, which silently signs the user out. `channel: 'chromium'` runs the full build in both modes.
 */
export function browserLaunchOptions(visible: boolean) {
  return {
    channel: 'chromium',
    headless: headless() || !visible,
    viewport: null,
    args: ['--no-first-run', '--no-default-browser-check'],
  };
}

/** Runs `fn` with the persistent GitHub profile open; one at a time. */
function withContext<T>(opts: { visible: boolean }, fn: (ctx: BrowserContext) => Promise<T>): Promise<T> {
  const run = async () => {
    busy = true;
    const { chromium } = await import('playwright');
    fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
    let ctx: BrowserContext;
    try {
      ctx = await chromium.launchPersistentContext(PROFILE_DIR, browserLaunchOptions(opts.visible));
    } catch (e) {
      busy = false;
      throw friendlyLaunchError(e);
    }
    try {
      return await fn(ctx);
    } finally {
      await ctx.close().catch(() => undefined);
      busy = false;
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

/** GitHub sets `logged_in=yes` and `dotcom_user=<login>` once you are signed in. */
async function signedInUser(ctx: BrowserContext): Promise<string | null> {
  const cookies = await ctx.cookies(webBase());
  const loggedIn = cookies.find((c) => c.name === 'logged_in')?.value === 'yes';
  const user = cookies.find((c) => c.name === 'dotcom_user')?.value;
  return loggedIn ? user || 'GitHub user' : null;
}

/**
 * Opens a visible window on GitHub's sign-in page and waits (in the background) until the user
 * has signed in, then saves the session. Poll `githubLoginStatus()` for the result.
 */
export function startGithubLogin(): void {
  if (loginState === 'waiting_for_login') return;
  if (busy) throw Object.assign(new Error('The MergeFalcon GitHub window is busy (a merge may be running). Try again in a moment.'), { status: 409 });
  loginState = 'waiting_for_login';
  lastError = null;
  void withContext({ visible: true }, async (ctx) => {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    const already = await signedInUser(ctx);
    if (!already) await page.goto(`${webBase()}/login`);
    const cancelled = new Promise<'cancelled'>((resolve) => {
      cancelLogin = () => resolve('cancelled');
    });
    const closed = new Promise<'closed'>((resolve) => ctx.on('close', () => resolve('closed')));
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    let user = already;
    while (!user) {
      const outcome = await Promise.race([cancelled, closed, new Promise<null>((r) => setTimeout(() => r(null), 1000))]);
      if (outcome === 'cancelled') throw new Error('Sign-in cancelled.');
      if (outcome === 'closed') throw new Error('The GitHub window was closed before you signed in.');
      if (Date.now() > deadline) throw new Error('Sign-in timed out after 10 minutes. Try again.');
      user = await signedInUser(ctx).catch(() => null);
    }
    writeSession({ username: user, signedInAt: new Date().toISOString() });
  })
    .then(() => {
      loginState = null;
    })
    .catch((e) => {
      loginState = null;
      lastError = e instanceof Error ? e.message : 'Sign-in failed.';
      if (!readSession()) fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    })
    .finally(() => {
      cancelLogin = null;
    });
}

export function cancelGithubLogin(): void {
  cancelLogin?.();
}

/** Signs out on GitHub (best effort) and deletes the saved browser profile. */
export async function githubLogout(): Promise<void> {
  if (busy && loginState !== 'waiting_for_login') {
    throw Object.assign(new Error('A merge is using the GitHub window. Try again when it finishes.'), { status: 409 });
  }
  cancelGithubLogin();
  if (fs.existsSync(PROFILE_DIR)) {
    await withContext({ visible: false }, async (ctx) => {
      if (!(await signedInUser(ctx))) return;
      const page = await ctx.newPage();
      await page.goto(`${webBase()}/logout`, { timeout: 30_000 });
      // GitHub asks to confirm; the form posts and ends this browser's session on GitHub.
      const button = page.locator('form[action$="/logout"] [type="submit"], form[action$="/logout"] button').first();
      if (await button.count()) await Promise.all([page.waitForLoadState().catch(() => undefined), button.click({ timeout: 10_000 })]);
    }).catch(() => undefined);
  }
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  writeSession(null);
  lastError = null;
}

// ---------------------------------------------------------------- pull requests

export interface PrInfo {
  number: number;
  url: string;
  created: boolean;
}

function pullNumberFrom(url: string, owner: string, repo: string): number | null {
  const m = url.match(new RegExp(`/${owner}/${repo}/pull/(\\d+)(?:[/?#]|$)`, 'i'));
  return m ? Number(m[1]) : null;
}

async function waitForPullUrl(page: Page, owner: string, repo: string, timeoutMs: number): Promise<number | null> {
  try {
    await page.waitForURL((u) => pullNumberFrom(u.toString(), owner, repo) !== null, { timeout: timeoutMs });
    return pullNumberFrom(page.url(), owner, repo);
  } catch {
    return null;
  }
}

/** An open PR for these branches: GitHub shows a "View pull request" link on the compare page. */
async function existingPullOnComparePage(page: Page, owner: string, repo: string): Promise<{ number: number; url: string } | null> {
  const link = page.locator(`a[href*="/${owner}/${repo}/pull/"]`).filter({ hasText: /view pull request/i }).first();
  if (!(await link.count())) return null;
  const n = pullNumberFrom((await link.getAttribute('href')) ?? '', owner, repo);
  return n ? { number: n, url: `${webBase()}/${owner}/${repo}/pull/${n}` } : null;
}

function compareUrl(owner: string, repo: string, source: string, target: string, query?: URLSearchParams): string {
  return `${webBase()}/${owner}/${repo}/compare/${encodeURIComponent(target)}...${encodeURIComponent(source)}${query ? `?${query}` : ''}`;
}

/** The open pull request source → target, without creating one. Runs hidden. */
export async function findOpenPullRequest(owner: string, repo: string, source: string, target: string): Promise<{ number: number; url: string } | null> {
  if (!isGithubSignedIn()) return null;
  return withContext({ visible: false }, async (ctx) => {
    const page = await ctx.newPage();
    await page.goto(compareUrl(owner, repo, source, target), { timeout: 60_000 });
    return existingPullOnComparePage(page, owner, repo);
  });
}

/** Posts a comment on a pull request in the visible window. False if the comment box wasn't found or the post didn't go through. */
export async function commentOnPullRequest(owner: string, repo: string, number: number, body: string): Promise<boolean> {
  if (!isGithubSignedIn()) return false;
  return withContext({ visible: true }, async (ctx) => {
    if (!(await signedInUser(ctx))) {
      writeSession(null);
      throw new Error('Your GitHub session has expired. Sign in again in Settings > GitHub login.');
    }
    const page = await ctx.newPage();
    await page.goto(`${webBase()}/${owner}/${repo}/pull/${number}`, { timeout: 60_000 });
    const box = page
      .locator('textarea[name="comment[body]"], textarea#new_comment_field, textarea[placeholder*="comment" i], textarea[aria-label*="comment" i]')
      .first();
    try {
      await box.waitFor({ state: 'visible', timeout: 15_000 });
      await box.fill(body.slice(0, 60_000));
      await page.getByRole('button', { name: 'Comment', exact: true }).first().click({ timeout: 10_000 });
      // GitHub empties the box once the comment is posted.
      for (let i = 0; i < 30; i++) {
        await page.waitForTimeout(500);
        if (!(await box.isVisible().catch(() => false)) || (await box.inputValue().catch(() => '')) === '') return true;
      }
      return false;
    } catch {
      return false;
    }
  });
}

export interface EnsurePrParams {
  owner: string;
  repo: string;
  source: string;
  target: string;
  title: string;
  body: string;
  log: (level: 'info' | 'success' | 'warning' | 'error', message: string) => void;
}

/**
 * Opens (or finds) the pull request source → target using the signed-in GitHub window.
 * Clicks "Create pull request" itself; if it can't, waits for the user to click it.
 */
export async function ensurePullRequest(p: EnsurePrParams): Promise<PrInfo> {
  if (!isGithubSignedIn()) throw new Error('Sign in to GitHub in Settings first.');
  return withContext({ visible: true }, async (ctx) => {
    if (!(await signedInUser(ctx))) {
      writeSession(null);
      throw new Error('Your GitHub session has expired. Sign in again in Settings > GitHub login.');
    }
    const page = await ctx.newPage();
    const q = new URLSearchParams({ expand: '1', title: p.title, body: p.body.slice(0, MAX_BODY_CHARS) });
    await page.goto(compareUrl(p.owner, p.repo, p.source, p.target, q), { timeout: 60_000 });

    const existing = await existingPullOnComparePage(page, p.owner, p.repo);
    if (existing) return { ...existing, created: false };

    const button = page.getByRole('button', { name: 'Create pull request', exact: true }).first();
    let number: number | null = null;
    try {
      await button.waitFor({ state: 'visible', timeout: 15_000 });
      await button.click({ timeout: 10_000 });
      number = await waitForPullUrl(page, p.owner, p.repo, 30_000);
    } catch {
      number = null;
    }

    if (!number) {
      p.log('warning', 'Could not click "Create pull request" automatically. Click it in the MergeFalcon GitHub window; the merge continues as soon as the pull request exists.');
      await page.bringToFront().catch(() => undefined);
      number = await waitForPullUrl(page, p.owner, p.repo, MANUAL_CLICK_TIMEOUT_MS);
      if (!number) throw new Error('No pull request was created within 10 minutes.');
    }
    return { number, url: `${webBase()}/${p.owner}/${p.repo}/pull/${number}`, created: true };
  });
}

/** Open pull requests from the repository's pull request list page. Runs hidden. Best effort: GitHub's page markup can change. */
export async function listOpenPullRequests(owner: string, repo: string, target?: string): Promise<OpenPullRequest[]> {
  if (!isGithubSignedIn()) return [];
  const q = `is:pr is:open sort:created-asc${target ? ` base:${target}` : ''}`;
  return withContext({ visible: false }, async (ctx) => {
    const page = await ctx.newPage();
    await page.goto(`${webBase()}/${owner}/${repo}/pulls?q=${encodeURIComponent(q)}`, { timeout: 60_000 });
    const rows = await page.$$eval(
      'a[href*="/pull/"]',
      (links) => links.map((a) => ({ href: a.getAttribute('href') ?? '', text: (a.textContent ?? '').trim() }))
    );
    const seen = new Map<number, OpenPullRequest>();
    const prefix = `/${owner}/${repo}/pull/`.toLowerCase();
    for (const r of rows) {
      const hrefPath = new URL(r.href, webBase()).pathname;
      if (!hrefPath.toLowerCase().startsWith(prefix)) continue;
      const rest = hrefPath.slice(prefix.length);
      if (!/^\d+$/.test(rest) || !r.text || /^#?\d+$/.test(r.text)) continue;
      const n = Number(rest);
      if (!seen.has(n)) seen.set(n, { number: n, url: `${webBase()}/${owner}/${repo}/pull/${n}`, title: r.text, author: '', source: '', target: target ?? '', draft: false });
    }
    return [...seen.values()].slice(0, 50);
  });
}

/** The target branch in a pull request page. GitHub's page data has it as JSON; older pages in a title. */
export function targetFromPullPage(html: string): string | null {
  const json = html.match(/"baseBranch":("(?:[^"\\]|\\.)*")/)?.[1];
  if (json) {
    try {
      return (JSON.parse(json) as string) || null;
    } catch {
      return null;
    }
  }
  return html.match(/<span title="[^":]+:([^"]+)"[^>]*\bbase-ref\b/)?.[1] ?? null;
}

/** The branch a pull request merges into (null when it can't tell). Runs hidden. */
export async function pullRequestTarget(owner: string, repo: string, number: number): Promise<string | null> {
  if (!isGithubSignedIn()) return null;
  return withContext({ visible: false }, async (ctx) => {
    const res = await ctx.request.get(`${webBase()}/${owner}/${repo}/pull/${number}`, { timeout: 30_000 });
    return res.ok() ? targetFromPullPage(await res.text()) : null;
  }).catch(() => null);
}

/** Whether GitHub shows the pull request as merged (null when it can't tell). Runs hidden. */
export async function isPullRequestMerged(owner: string, repo: string, number: number): Promise<boolean | null> {
  if (!isGithubSignedIn()) return null;
  return withContext({ visible: false }, async (ctx) => {
    const res = await ctx.request.get(`${webBase()}/${owner}/${repo}/pull/${number}`, { timeout: 30_000 });
    if (!res.ok()) return null;
    const html = await res.text();
    if (/State--merged|title="Status: Merged"|data-status="merged"/i.test(html)) return true;
    if (/State--open|title="Status: Open"/i.test(html)) return false;
    return null;
  }).catch(() => null);
}
