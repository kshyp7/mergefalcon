/**
 * A GitHub in memory, for the demo and the tests: branches that change files, pull requests, and
 * GitHub's own answers. A pull request conflicts when its target changed one of its files since.
 */
import type { GithubApi, GithubRepository, PullRequest, PullRequestChecks } from '../../server/githubRuns.ts';

export interface SamplePull extends PullRequest {
  files: string[];
  merged?: boolean;
  closed?: boolean;
  /** GitHub's mergeable_state when there is no conflict. */
  state: string;
  checks: PullRequestChecks['checks'];
  review: PullRequestChecks['review'];
  /** How often GitHub still answers "working it out". */
  undecided: number;
  body?: string;
}

export interface SampleRepo {
  info: GithubRepository;
  /** Branch → the files it changes compared with its target. */
  branches: Record<string, string[]>;
  pulls: SamplePull[];
  /** Target branch → files changed in it since the branches were made. */
  changed: Record<string, string[]>;
}

export function samplePull(repo: string, p: Partial<SamplePull> & { number: number; source: string; target: string }): SamplePull {
  return { url: `https://github.com/${repo}/pull/${p.number}`, title: p.source, author: 'arjun', draft: false, files: [], state: 'clean', checks: 'none', review: 'ok', undecided: 1, ...p };
}

export function sampleRepo(fullName: string, branches: SampleRepo['branches'], pulls: SamplePull[] = [], changed: SampleRepo['changed'] = {}): SampleRepo {
  return { info: { fullName, private: true, archived: false, defaultBranch: 'main', canPush: true, mergeMethods: ['merge', 'squash', 'rebase'] }, branches, pulls, changed };
}

function acme(): SampleRepo[] {
  const api = 'acme/shop-api';
  const web = 'acme/shop-web';
  const env = { main: [], staging: [], development: [] };
  return [
    sampleRepo(
      api,
      { ...env, 'feature/discount-codes': ['src/pricing.js'], 'feature/order-notes': ['src/orders.js'], 'feature/free-shipping': ['src/pricing.js'], 'feature/gift-cards': ['src/payments.js'], 'fix/tax-rounding': ['src/tax.js'], 'chore/logging': ['src/log.js'] },
      [
        samplePull(api, { number: 12, source: 'feature/discount-codes', target: 'development', title: 'Add discount codes', files: ['src/pricing.js'] }),
        samplePull(api, { number: 14, source: 'feature/order-notes', target: 'development', title: 'Let customers add a note to an order', author: 'meera', files: ['src/orders.js'] }),
        samplePull(api, { number: 15, source: 'feature/free-shipping', target: 'development', title: 'Free shipping above a limit', author: 'priya', files: ['src/pricing.js'] }),
        samplePull(api, { number: 16, source: 'feature/gift-cards', target: 'development', title: 'Pay with a gift card', author: 'meera', files: ['src/payments.js'] }),
      ],
      { development: ['src/payments.js'] }
    ),
    sampleRepo(web, { ...env, 'feature/dark-mode': ['theme.css'], 'feature/checkout': ['checkout.js'] }, [
      samplePull(web, { number: 7, source: 'feature/checkout', target: 'staging', title: 'New checkout page', author: 'priya', files: ['checkout.js'], state: 'blocked', review: 'required' }),
    ]),
    sampleRepo('acme/shop-mobile', { ...env }),
    sampleRepo('acme/design-system', { main: [] }),
  ];
}

export function sampleGithub(delayMs = 0, repos: SampleRepo[] = acme()): GithubApi {
  const pause = () => new Promise((r) => setTimeout(r, delayMs));
  const find = (repo: string) => {
    const r = repos.find((x) => x.info.fullName.toLowerCase() === repo.toLowerCase());
    if (!r) throw new Error(`GitHub: ${repo} was not found.`);
    return r;
  };
  const pull = (repo: string, number: number) => {
    const p = find(repo).pulls.find((x) => x.number === number);
    if (!p) throw new Error(`GitHub: pull request #${number} was not found.`);
    return p;
  };
  const conflicts = (repo: string, p: SamplePull) => p.files.some((f) => (find(repo).changed[p.target] ?? []).includes(f));

  return {
    async listRepositories() {
      await pause();
      return repos.map((r) => r.info);
    },
    async getRepository(repo) {
      return repos.find((x) => x.info.fullName.toLowerCase() === repo.toLowerCase())?.info ?? null;
    },
    async listBranches(repo) {
      await pause();
      return Object.keys(find(repo).branches);
    },
    async listOpenPullRequests(repo) {
      await pause();
      return find(repo).pulls.filter((p) => !p.merged && !p.closed);
    },
    async listConflicts(repo) {
      await pause();
      return { conflicting: find(repo).pulls.filter((p) => !p.merged && !p.closed && conflicts(repo, p)).map((p) => p.number), undecided: false };
    },
    async compare(repo, source, target) {
      await pause();
      const r = find(repo);
      if (!r.branches[source] || !r.branches[target]) return null;
      const files = r.pulls.some((p) => p.merged && p.source === source && p.target === target) ? [] : r.branches[source];
      return { ahead: files.length, commits: files.map((f) => `Change ${f}`), files };
    },
    async findOpenPullRequest(repo, source, target) {
      const p = find(repo).pulls.find((x) => !x.merged && !x.closed && x.source === source && x.target === target);
      return p ? { number: p.number, url: p.url } : null;
    },
    async createPullRequest(repo, p) {
      await pause();
      const r = find(repo);
      const number = Math.max(0, ...r.pulls.map((x) => x.number)) + 1;
      r.pulls.push(samplePull(r.info.fullName, { number, source: p.source, target: p.target, title: p.title, body: p.body, files: r.branches[p.source] }));
      return { number, url: `https://github.com/${r.info.fullName}/pull/${number}` };
    },
    async readPullRequest(repo, number) {
      await pause();
      const p = pull(repo, number);
      const waiting = p.undecided-- > 0;
      const conflict = conflicts(repo, p);
      return { ...p, open: !p.merged && !p.closed, merged: Boolean(p.merged), mergeable: waiting ? null : !conflict, state: waiting ? 'unknown' : conflict ? 'dirty' : p.state, headSha: `sha${number}` };
    },
    async readChecks(repo, number) {
      const { checks, review } = pull(repo, number);
      return { checks, review };
    },
    async mergePullRequest(repo, number) {
      await pause();
      const p = pull(repo, number);
      if (conflicts(repo, p)) return { refused: 'Pull Request is not mergeable' };
      p.merged = true;
      (find(repo).changed[p.target] ??= []).push(...p.files);
      return { commit: `c0ffee${number}`.padEnd(40, '0') };
    },
  };
}
