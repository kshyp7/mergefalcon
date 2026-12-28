/**
 * GitHub through the GitHub CLI (gh), the only way MergeFalcon signs in.
 *
 * Every GitHub request is made by gh itself, so MergeFalcon never sees, stores or renews a token:
 * gh keeps it in the system's credential store. When gh is not on this machine, signing in downloads
 * the official release into data/gh/, after checking it against the SHA-256 GitHub publishes for it.
 */
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './appStore.ts';
import type { GithubApi, GithubRepository, PullRequest, PullRequestChecks } from './githubRuns.ts';

const HOST = 'github.com';
/** Where the one-time code is typed. Fixed here, never taken from program output. */
const DEVICE_URL = 'https://github.com/login/device';
const EXE = process.platform === 'win32' ? 'gh.exe' : 'gh';
const OWN_DIR = path.join(DATA_DIR, 'gh');

// ---------------------------------------------------------------- finding and running gh

const isFile = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

/** gh on this machine (MERGEFALCON_GH_PATH, PATH, usual places), else the copy MergeFalcon downloaded. */
function findGh(): string | null {
  const chosen = process.env['MERGEFALCON_GH_PATH']?.trim();
  const places = chosen
    ? [chosen]
    : [...(process.env['PATH'] ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin'].filter((d) => path.isAbsolute(d)).map((d) => path.join(d, EXE));
  return [...places, path.join(OWN_DIR, 'bin', EXE)].find(isFile) ?? null;
}

/** Only the account signed in with gh counts, so token variables (which would win over it) are left out. */
function ghEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' } as NodeJS.ProcessEnv;
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_REPO', 'GH_DEBUG', 'GH_FORCE_TTY', 'CLICOLOR_FORCE']) delete env[name];
  return env;
}

interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runGh(exe: string, args: string[], input?: string): Promise<GhResult> {
  return new Promise((resolve) => {
    const child = execFile(exe, args, { cwd: DATA_DIR, env: ghEnv(), timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout, stderr: stderr || (err && !stdout ? err.message : '') });
    });
    child.stdin?.on('error', () => undefined); // gh stopped before reading it: its exit code says why
    child.stdin?.end(input ?? '');
  });
}

const needsLogin = (r: GhResult) => r.code === 4 || /HTTP 401|gh auth login/i.test(r.stderr);

// ---------------------------------------------------------------- downloading gh

const OS_NAME: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', linux: 'linux', win32: 'windows' };
const ARCH_NAME: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
const MAX_DOWNLOAD = 100 * 1024 * 1024;

interface Release {
  tag_name?: string;
  assets?: { name: string; browser_download_url: string; digest?: string | null }[];
}

async function download(url: string, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, { headers: { 'User-Agent': 'MergeFalcon' }, signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res;
}

/** Downloads the latest official gh into data/gh/. Nothing is installed system-wide, and nothing runs before its checksum matched. */
async function installGh(signal: AbortSignal): Promise<string> {
  const os = OS_NAME[process.platform];
  const arch = ARCH_NAME[process.arch];
  if (!os || !arch) throw new Error('There is no ready-made GitHub CLI for this system.');

  const testUrl = process.env['MERGEFALCON_GH_RELEASE_URL']?.trim();
  const release = (await (await download(testUrl || 'https://api.github.com/repos/cli/cli/releases/latest', signal)).json()) as Release;
  const wanted = `gh_${(release.tag_name ?? '').replace(/^v/, '')}_${os}_${arch}.${os === 'linux' ? 'tar.gz' : 'zip'}`;
  const asset = release.assets?.find((a) => a.name === wanted);
  const sha256 = asset?.digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1];
  if (!asset || !sha256) throw new Error(`The latest release has no ${wanted} with a checksum.`);
  if (!testUrl && !asset.browser_download_url.startsWith('https://github.com/cli/cli/releases/download/')) throw new Error('The download address is not the official one.');

  const res = await download(asset.browser_download_url, signal);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_DOWNLOAD) throw new Error('The download is larger than expected.');
  const bytes = Buffer.from(await res.arrayBuffer());
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('The download does not match its checksum, so it was not used.');

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = fs.mkdtempSync(path.join(DATA_DIR, 'gh-setup-'));
  try {
    const archive = path.join(temp, 'archive');
    const out = path.join(temp, 'out');
    fs.writeFileSync(archive, bytes);
    fs.mkdirSync(out);
    // The tar of macOS and Windows also reads zip files.
    const tar = process.platform === 'win32' ? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : process.platform === 'darwin' ? '/usr/bin/tar' : 'tar';
    await new Promise<void>((resolve, reject) => {
      execFile(tar, ['-xf', archive, '-C', out], (err) => (err ? reject(new Error('The download could not be unpacked.')) : resolve()));
    });
    const top = [out, ...fs.readdirSync(out).map((d) => path.join(out, d))].find((d) => isFile(path.join(d, 'bin', EXE)));
    if (!top) throw new Error('The download does not contain gh.');
    fs.chmodSync(path.join(top, 'bin', EXE), 0o755);
    if ((await runGh(path.join(top, 'bin', EXE), ['--version'])).code !== 0) throw new Error('The downloaded GitHub CLI does not start on this system.');
    signal.throwIfAborted();
    fs.rmSync(OWN_DIR, { recursive: true, force: true });
    fs.renameSync(top, OWN_DIR);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return path.join(OWN_DIR, 'bin', EXE);
}

// ---------------------------------------------------------------- signing in and out

export interface GithubLoginStatus {
  state: 'signed_out' | 'installing' | 'waiting_for_login' | 'signed_in';
  username: string | null;
  error: string | null;
  /** Whether gh is on this machine; signing in sets it up when it isn't. */
  installed: boolean;
  /** While waiting: the code to type on GitHub, and where. */
  code: string | null;
  verifyUrl: string;
  /** While waiting: what gh printed, when no code was recognised in it. */
  instructions?: string | null;
  /** Demo mode: nobody is signed in and gh is not used. */
  demo?: boolean;
}

const LOGIN_TIMEOUT_MS = 16 * 60_000; // GitHub's code lasts 15 minutes
/** gh waits for GitHub's code without a limit, so a connection that hangs would hang forever. */
const codeTimeoutMs = () => Number(process.env['MERGEFALCON_CODE_TIMEOUT_MS']) || 15_000;
const CODE_TRIES = 3;

class NoCodeError extends Error {}

/** The code in gh's text, whatever its length or grouping: "one-time code: AB12-CD34" or "One-time code (AB12-CD34) copied". */
export function findLoginCode(text: string): string | null {
  return text.match(/[Oo]ne-time code\s*[:(]?\s*([A-Z0-9]{3,}(?:[- ][A-Z0-9]{3,})*)(?![A-Za-z0-9])/)?.[1] ?? null;
}
const plainText = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

let account: { username: string | null; checkedAt: number } = { username: null, checkedAt: 0 };
let checking: Promise<void> | null = null;
let lastError: string | null = null;
interface Login {
  state: 'installing' | 'waiting_for_login';
  code: string | null;
  said: string;
  abort: AbortController;
}
let login: Login | null = null;

async function checkAccount(): Promise<void> {
  const exe = findGh();
  if (!exe) {
    account = { username: null, checkedAt: Date.now() };
    return;
  }
  const r = await runGh(exe, ['api', '--hostname', HOST, 'user', '--jq', '.login']);
  const name = r.stdout.trim();
  if (r.code === 0 && name) {
    account = { username: name, checkedAt: Date.now() };
    lastError = null;
  } else if (needsLogin(r)) {
    if (account.username) lastError = 'GitHub ended your sign-in. Sign in again.';
    account = { username: null, checkedAt: Date.now() };
  } else {
    // Offline or GitHub is down: someone who was signed in still is.
    if (!account.username) lastError = `Could not ask GitHub who is signed in. ${lastLine(r.stderr)}`.trim();
    account.checkedAt = Date.now();
  }
}

const lastLine = (text: string) => text.trim().split('\n').pop()?.trim() ?? '';

/** Who is signed in. Asks GitHub at most once a minute, or every 3 seconds while nobody is. */
export async function githubLoginStatus(fresh = false): Promise<GithubLoginStatus> {
  if (!login && (fresh || Date.now() - account.checkedAt > (account.username ? 60_000 : 3_000))) {
    checking ??= checkAccount().finally(() => {
      checking = null;
    });
    await checking;
  }
  return {
    state: login?.state ?? (account.username ? 'signed_in' : 'signed_out'),
    username: login ? null : account.username,
    error: login ? null : lastError,
    installed: findGh() !== null,
    code: login?.code ?? null,
    instructions: login && !login.code && login.said ? login.said : null,
    verifyUrl: DEVICE_URL,
  };
}

/** Starts signing in, setting gh up first when it is missing. Progress is in githubLoginStatus(). */
export function startGithubLogin(): void {
  if (login) return;
  const abort = new AbortController();
  const mine: Login = { state: findGh() ? 'waiting_for_login' : 'installing', code: null, said: '', abort };
  login = mine;
  lastError = null;
  void (async () => {
    let error: string | null = null;
    try {
      let exe = findGh();
      if (!exe) {
        exe = await installGh(abort.signal).catch((e) => {
          throw new Error(`Could not set up the GitHub CLI: ${e instanceof Error ? e.message : 'unknown error'} You can install it yourself from https://cli.github.com and try again.`);
        });
        mine.state = 'waiting_for_login';
      }
      for (let attempt = 1; ; attempt++) {
        try {
          await deviceLogin(exe, mine);
          break;
        } catch (e) {
          if (!(e instanceof NoCodeError) || attempt === CODE_TRIES || abort.signal.aborted) throw e;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : 'Signing in failed.';
    }
    if (login === mine) login = null; // else it was cancelled
    if (abort.signal.aborted) return;
    account.checkedAt = 0;
    lastError = error;
    if (!error) await githubLoginStatus(true);
  })();
}

function deviceLogin(exe: string, mine: Login): Promise<void> {
  mine.abort.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Without a terminal, gh prints a one-time code and waits until it is typed on github.com.
    const child = spawn(exe, ['auth', 'login', '--hostname', HOST, '--web'], { cwd: DATA_DIR, env: ghEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const read = (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-8_000);
      mine.said = plainText(output).trim();
      mine.code ??= findLoginCode(mine.said);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    const stop = () => child.kill();
    const timer = setTimeout(stop, LOGIN_TIMEOUT_MS);
    let noCode = false;
    const codeTimer = setTimeout(() => {
      if (mine.said) return; // gh got an answer: the person reads it themselves if it holds no known code
      noCode = true;
      stop();
    }, codeTimeoutMs());
    mine.abort.signal.addEventListener('abort', stop, { once: true });
    child.on('error', (e) => {
      clearTimeout(timer);
      clearTimeout(codeTimer);
      reject(new Error(`The GitHub CLI could not start: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(codeTimer);
      if (code === 0) return resolve();
      if (noCode) {
        return reject(new NoCodeError(`GitHub did not send a code. Check your internet connection, VPN or firewall, then try again.`));
      }
      reject(new Error(/expired/i.test(output) || code === null ? 'The code expired before it was used. Sign in again to get a new one.' : `GitHub sign-in did not finish. ${lastLine(output)}`.trim()));
    });
  });
}

export function cancelGithubLogin(): void {
  login?.abort.abort();
  login = null;
}

/** Signs out of gh on this machine: MergeFalcon and the terminal share the sign-in. */
export async function githubLogout(): Promise<void> {
  const exe = findGh();
  const { username } = await githubLoginStatus(true);
  if (exe && username) {
    const args = ['auth', 'logout', '--hostname', HOST];
    let r = await runGh(exe, [...args, '--user', username]);
    if (/unknown flag/.test(r.stderr)) r = await runGh(exe, args); // gh before 2.40
    if (r.code !== 0) throw new Error(`Could not sign out. ${lastLine(r.stderr)}`.trim());
  }
  account = { username: null, checkedAt: 0 };
  lastError = null;
}

// ---------------------------------------------------------------- pull requests

async function api<T>(method: 'GET' | 'POST' | 'PUT', route: string, what: string, body?: unknown): Promise<{ status: number; data: T }> {
  const exe = findGh();
  if (!exe) throw new Error('The GitHub CLI is missing. Sign in again under Settings > GitHub login to set it up.');
  const args = ['api', '--hostname', HOST, '--include', '--method', method, '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', route];
  const r = await runGh(exe, body ? [...args, '--input', '-'] : args, body ? JSON.stringify(body) : undefined);
  // --include prints the status line and headers, an empty line, then the body.
  const status = Number(r.stdout.match(/^HTTP\/\S+ (\d{3})/)?.[1] ?? 0);
  if (status === 401 || (!status && needsLogin(r))) {
    account = { username: null, checkedAt: 0 };
    throw new Error('GitHub ended your sign-in. Sign in again under Settings > GitHub login.');
  }
  if (!status) throw new Error(`Could not ${what}: GitHub could not be reached. ${lastLine(r.stderr)}`.trim());
  const text = r.stdout.slice(r.stdout.search(/\r?\n\r?\n/)).trim();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status, data: data as T };
}

function apiError(what: string, status: number, data: unknown): Error {
  const { message = '', errors } = (data ?? {}) as { message?: string; errors?: { message?: string }[] };
  const detail = [message, ...(Array.isArray(errors) ? errors.map((e) => e?.message) : [])].filter(Boolean).join(': ');
  if (status === 403 || status === 404) return new Error(`Your GitHub account can't ${what} in this repository. Check that it has access. ${detail}`.trim());
  return new Error(`GitHub could not ${what} (${status}). ${detail}`.trim());
}

const enc = encodeURIComponent;

interface ApiPull {
  number: number;
  html_url: string;
  title: string;
  merged?: boolean;
  draft?: boolean;
  state?: string;
  mergeable?: boolean | null;
  mergeable_state?: string;
  user?: { login?: string };
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
}

/** GitHub refuses pull request descriptions over 65,536 characters. */
const MAX_GITHUB_BODY = 65_000;

async function findOpen(owner: string, repo: string, source: string, target: string): Promise<{ number: number; url: string } | null> {
  const what = 'read pull requests';
  const res = await api<ApiPull[]>('GET', `repos/${enc(owner)}/${enc(repo)}/pulls?state=open&head=${enc(`${owner}:${source}`)}&base=${enc(target)}&per_page=5`, what);
  if (res.status !== 200) throw apiError(what, res.status, res.data);
  const pr = res.data[0];
  return pr ? { number: pr.number, url: pr.html_url } : null;
}

const repoRoute = (repo: string) => `repos/${repo.split('/').map(enc).join('/')}`;

async function get<T>(route: string, what: string): Promise<T> {
  const res = await api<T>('GET', route, what);
  if (res.status !== 200) throw apiError(what, res.status, res.data);
  return res.data;
}

/** Reads pages of 100 until one is not full. */
async function getAll<T>(route: string, what: string, maxPages: number): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const items = await get<T[]>(`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`, what);
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

interface ApiRepo {
  full_name: string;
  private?: boolean;
  archived?: boolean;
  default_branch?: string;
  permissions?: { push?: boolean };
  allow_merge_commit?: boolean;
  allow_squash_merge?: boolean;
  allow_rebase_merge?: boolean;
}

function toRepository(r: ApiRepo): GithubRepository {
  const allowed = [r.allow_merge_commit !== false && 'merge', r.allow_squash_merge !== false && 'squash', r.allow_rebase_merge !== false && 'rebase'].filter((m) => m !== false);
  return {
    fullName: r.full_name,
    private: Boolean(r.private),
    archived: Boolean(r.archived),
    defaultBranch: r.default_branch ?? '',
    canPush: Boolean(r.permissions?.push),
    mergeMethods: allowed as GithubRepository['mergeMethods'],
  };
}

const toPull = (pr: ApiPull): PullRequest => ({
  number: pr.number,
  url: pr.html_url,
  title: pr.title,
  author: pr.user?.login ?? '',
  source: pr.head?.ref ?? '',
  target: pr.base?.ref ?? '',
  draft: Boolean(pr.draft),
});

const CHECKS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewDecision
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  } }
}`;

const CONFLICTS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      nodes { number mergeable }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export const ghGithub: GithubApi = {
  async listRepositories() {
    const repos = await getAll<ApiRepo>('user/repos?sort=pushed&affiliation=owner,collaborator,organization_member', 'list your repositories', 10);
    return repos.map(toRepository);
  },
  async getRepository(repo) {
    const what = 'open the repository';
    const res = await api<ApiRepo>('GET', repoRoute(repo), what);
    if (res.status === 404) return null;
    if (res.status !== 200) throw apiError(what, res.status, res.data);
    return toRepository(res.data);
  },
  async listBranches(repo) {
    return (await getAll<{ name: string }>(`${repoRoute(repo)}/branches`, 'list branches', 20)).map((b) => b.name);
  },
  async listOpenPullRequests(repo) {
    return (await getAll<ApiPull>(`${repoRoute(repo)}/pulls?state=open&sort=created&direction=asc`, 'list pull requests', 5)).map(toPull);
  },
  async listConflicts(repo) {
    const what = 'check for conflicts';
    const [owner, name] = repo.split('/');
    interface Answer {
      data?: { repository?: { pullRequests?: { nodes: { number: number; mergeable: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } };
    }
    const all: { number: number; mergeable: string }[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const res: { status: number; data: Answer } = await api<Answer>('POST', 'graphql', what, { query: CONFLICTS_QUERY, variables: { owner, name, after } });
      const list = res.data?.data?.repository?.pullRequests;
      if (!list) throw apiError(what, res.status, res.data);
      all.push(...list.nodes);
      if (!list.pageInfo.hasNextPage) break;
      after = list.pageInfo.endCursor;
    }
    return { conflicting: all.filter((p) => p.mergeable === 'CONFLICTING').map((p) => p.number), undecided: all.some((p) => p.mergeable === 'UNKNOWN') };
  },
  async compare(repo, source, target) {
    const what = 'compare the branches';
    interface Compared {
      ahead_by: number;
      commits?: { commit?: { message?: string } }[];
      files?: { filename: string }[];
    }
    const res = await api<Compared>('GET', `${repoRoute(repo)}/compare/${enc(target)}...${enc(source)}`, what);
    if (res.status === 404) return null;
    if (res.status !== 200) throw apiError(what, res.status, res.data);
    return {
      ahead: res.data.ahead_by,
      commits: (res.data.commits ?? []).map((c) => (c.commit?.message ?? '').split('\n')[0]),
      files: (res.data.files ?? []).map((f) => f.filename),
    };
  },
  findOpenPullRequest(repo, source, target) {
    const [owner, name] = repo.split('/');
    return findOpen(owner, name, source, target);
  },
  async createPullRequest(repo, p) {
    const what = 'open a pull request';
    const res = await api<ApiPull>('POST', `${repoRoute(repo)}/pulls`, what, { title: p.title.slice(0, 250), head: p.source, base: p.target, body: p.body.slice(0, MAX_GITHUB_BODY) });
    if (res.status !== 201) throw apiError(what, res.status, res.data);
    return { number: res.data.number, url: res.data.html_url };
  },
  async readPullRequest(repo, number) {
    const pr = await get<ApiPull>(`${repoRoute(repo)}/pulls/${number}`, 'read the pull request');
    return {
      ...toPull(pr),
      open: pr.state === 'open',
      merged: Boolean(pr.merged),
      mergeable: pr.mergeable ?? null,
      state: pr.mergeable_state ?? 'unknown',
      headSha: pr.head?.sha ?? '',
    };
  },
  async readChecks(repo, number) {
    const [owner, name] = repo.split('/');
    interface Answer {
      data?: { repository?: { pullRequest?: { reviewDecision?: string | null; commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[] } } } };
    }
    const res = await api<Answer>('POST', 'graphql', 'read the checks', { query: CHECKS_QUERY, variables: { owner, name, number } });
    const pr = res.data?.data?.repository?.pullRequest;
    if (!pr) throw apiError('read the checks', res.status, res.data);
    const state = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
    const checks: Record<string, PullRequestChecks['checks']> = { SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: 'running', EXPECTED: 'running' };
    return {
      checks: state ? checks[state] ?? 'none' : 'none',
      review: pr.reviewDecision === 'REVIEW_REQUIRED' ? 'required' : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes_requested' : 'ok',
    };
  },
  async mergePullRequest(repo, number, method, headSha) {
    const what = 'merge the pull request';
    const res = await api<{ sha?: string; merged?: boolean; message?: string }>('PUT', `${repoRoute(repo)}/pulls/${number}/merge`, what, { merge_method: method, sha: headSha });
    if (res.status === 200 && res.data.merged) return { commit: res.data.sha ?? '' };
    if (res.status === 405 || res.status === 409) return { refused: res.data?.message || 'no reason given' };
    throw apiError(what, res.status, res.data);
  },
};
