/**
 * GitHub through the REST API with a token (the alternative to the Playwright browser login).
 *
 * A fine-grained personal access token limited to the project repositories, with
 * "Pull requests: Read and write" and "Contents: Read", is enough: least privilege.
 * Pushing still uses your own git credentials; the token is only used for pull requests.
 * The token is stored encrypted (AES-256-GCM) like the AI keys and never sent back to the browser.
 */
import { deleteAppSecret, getAppSecret, getAppSecretMask, setAppSecret } from './appStore.ts';
import { MAX_GITHUB_BODY, type OpenPullRequest, type PullRequestProvider } from './gitMerge.ts';

const SECRET_NAME = 'github_token';
const TOKEN_RE = /^(github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})$/;

function apiBase(): string {
  return (process.env['MERGEFALCON_GITHUB_API_URL']?.trim() || 'https://api.github.com').replace(/\/+$/, '');
}

function webBase(): string {
  return (process.env['MERGEFALCON_GITHUB_WEB_URL']?.trim() || 'https://github.com').replace(/\/+$/, '');
}

export interface GithubTokenStatus {
  saved: boolean;
  mask: string | null;
  username: string | null;
}

let cachedUser: { token: string; login: string } | null = null;

async function api<T>(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${apiBase()}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'MergeFalcon',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

function apiError(what: string, status: number, data: unknown): Error {
  const msg = (data as { message?: string } | null)?.message ?? '';
  if (status === 401) return new Error(`GitHub rejected the token (${what}). It may have expired or been revoked: save a new one in Settings.`);
  if (status === 403 || status === 404) {
    return new Error(`The GitHub token can't ${what}. Give it access to this repository with "Pull requests: Read and write". ${msg}`.trim());
  }
  return new Error(`GitHub API error while trying to ${what} (${status}). ${msg}`.trim());
}

export function githubTokenStatus(): GithubTokenStatus {
  const token = getAppSecret(SECRET_NAME);
  return {
    saved: Boolean(token),
    mask: token ? getAppSecretMask(SECRET_NAME) : null,
    username: token && cachedUser?.token === token ? cachedUser.login : null,
  };
}

export function hasGithubToken(): boolean {
  return Boolean(getAppSecret(SECRET_NAME));
}

/** Checks the token against GitHub, then saves it encrypted. Returns the account name. */
export async function saveGithubToken(raw: string): Promise<string> {
  const token = raw.trim();
  if (!TOKEN_RE.test(token)) {
    throw Object.assign(new Error('That does not look like a GitHub token. Fine-grained tokens start with "github_pat_".'), { status: 400 });
  }
  let res: { status: number; data: { login?: string } };
  try {
    res = await api<{ login?: string }>(token, 'GET', '/user');
  } catch {
    throw Object.assign(new Error('Could not reach GitHub to check the token.'), { status: 502 });
  }
  if (res.status !== 200 || !res.data?.login) throw Object.assign(apiError('sign in', res.status, res.data), { status: 400 });
  setAppSecret(SECRET_NAME, token);
  cachedUser = { token, login: res.data.login };
  return res.data.login;
}

export function removeGithubToken(): void {
  deleteAppSecret(SECRET_NAME);
  cachedUser = null;
}

/** Looks the account name up once, for the Settings card. */
export async function refreshGithubTokenUser(): Promise<string | null> {
  const token = getAppSecret(SECRET_NAME);
  if (!token) return null;
  if (cachedUser?.token === token) return cachedUser.login;
  try {
    const res = await api<{ login?: string }>(token, 'GET', '/user');
    if (res.status === 200 && res.data?.login) {
      cachedUser = { token, login: res.data.login };
      return res.data.login;
    }
  } catch {
    /* offline: show the mask only */
  }
  return null;
}

function requireToken(): string {
  const token = getAppSecret(SECRET_NAME);
  if (!token) throw new Error('The GitHub token is missing or can no longer be decrypted. Save it again in Settings.');
  return token;
}

const enc = encodeURIComponent;

interface ApiPull {
  number: number;
  html_url: string;
  title: string;
  merged?: boolean;
  merged_at?: string | null;
  draft?: boolean;
  user?: { login?: string };
  head?: { ref?: string; label?: string };
  base?: { ref?: string };
}

async function findOpen(owner: string, repo: string, source: string, target: string): Promise<{ number: number; url: string } | null> {
  const token = requireToken();
  const q = `/repos/${enc(owner)}/${enc(repo)}/pulls?state=open&head=${enc(`${owner}:${source}`)}&base=${enc(target)}&per_page=5`;
  const res = await api<ApiPull[]>(token, 'GET', q);
  if (res.status !== 200) throw apiError('read pull requests', res.status, res.data);
  const pr = res.data[0];
  return pr ? { number: pr.number, url: pr.html_url } : null;
}

export const tokenPullRequests: PullRequestProvider = {
  async ensurePullRequest(p) {
    const existing = await findOpen(p.owner, p.repo, p.source, p.target);
    if (existing) {
      p.log('info', `Using the open pull request #${existing.number}`);
      return { ...existing, created: false };
    }
    const res = await api<ApiPull>(requireToken(), 'POST', `/repos/${enc(p.owner)}/${enc(p.repo)}/pulls`, {
      title: p.title,
      head: p.source,
      base: p.target,
      body: p.body.slice(0, MAX_GITHUB_BODY),
    });
    if (res.status !== 201) throw apiError('open a pull request', res.status, res.data);
    p.log('success', `Opened pull request #${res.data.number}`);
    return { number: res.data.number, url: res.data.html_url, created: true };
  },
  async isMerged(owner, repo, number) {
    try {
      const res = await api<ApiPull>(requireToken(), 'GET', `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`);
      return res.status === 200 ? Boolean(res.data.merged || res.data.merged_at) : null;
    } catch {
      return null;
    }
  },
  findOpenPullRequest: findOpen,
  async pullRequestTarget(owner, repo, number) {
    const res = await api<ApiPull>(requireToken(), 'GET', `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`);
    return res.status === 200 ? res.data.base?.ref ?? null : null;
  },
  async commentOnPullRequest(owner, repo, number, body) {
    const res = await api<unknown>(requireToken(), 'POST', `/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`, { body: body.slice(0, MAX_GITHUB_BODY) });
    return res.status === 201;
  },
  async listOpenPullRequests(owner, repo, target) {
    const q = `/repos/${enc(owner)}/${enc(repo)}/pulls?state=open&per_page=50&sort=created&direction=asc${target ? `&base=${enc(target)}` : ''}`;
    const res = await api<ApiPull[]>(requireToken(), 'GET', q);
    if (res.status !== 200) throw apiError('list pull requests', res.status, res.data);
    return res.data.map(
      (pr): OpenPullRequest => ({
        number: pr.number,
        url: pr.html_url || `${webBase()}/${owner}/${repo}/pull/${pr.number}`,
        title: pr.title,
        author: pr.user?.login ?? '',
        source: pr.head?.ref ?? '',
        target: pr.base?.ref ?? '',
        draft: Boolean(pr.draft),
      })
    );
  },
};
