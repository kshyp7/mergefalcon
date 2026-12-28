/** Routes that work with GitHub: pick repositories, see branches and open pull requests, and create or merge pull requests. */
import type express from 'express';
import { createPullRequest, guarded, mergePullRequest, newResult, type GithubApi, type RunContext } from './githubRuns.ts';
import { saveMergeRun, type MergeRun, type MergeStep, type Project, type RunKind } from './projectStore.ts';

const MAX_ITEMS = 30;

export const isRepositoryName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(name);

/** Letters of any language and the punctuation git allows, except what is special to a shell. */
export function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 200) return false;
  if (branch.startsWith('-') || branch.endsWith('.') || branch.includes('..') || branch === '@') return false;
  if (branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))) return false;
  return /^[\p{L}\p{M}\p{N}._/#+@=%-]+$/u.test(branch);
}

type LogFor = (repo: string) => (level: MergeStep['level'], message: string) => void;

interface Shared {
  github: GithubApi;
  githubSignedIn: () => Promise<boolean>;
  loadProject: (req: express.Request, res: express.Response) => Project | null;
  canStart: (p: Project, res: express.Response) => Promise<boolean>;
  launch: (
    p: Project,
    res: express.Response,
    init: { kind: RunKind; sources: string[]; targetBranch: string },
    work: (run: MergeRun, logFor: LogFor, signal: AbortSignal) => Promise<boolean>
  ) => void;
}

const fail = (res: express.Response, status: number, error: string) => void res.status(status).json({ error });
const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 300) : '');
const messageOf = (e: unknown) => (e instanceof Error ? e.message : 'GitHub could not be reached.');

/** Asks GitHub about several repositories, a few at a time; one that fails doesn't hide the others. */
async function forEachRepository<T>(repos: string[], ask: (repo: string) => Promise<T>): Promise<{ answers: { repo: string; answer: T }[]; errors: string[] }> {
  const answers: { repo: string; answer: T }[] = [];
  const errors: string[] = [];
  for (let i = 0; i < repos.length; i += 5) {
    const group = repos.slice(i, i + 5);
    const settled = await Promise.allSettled(group.map(ask));
    settled.forEach((r, k) => (r.status === 'fulfilled' ? answers.push({ repo: group[k], answer: r.value }) : errors.push(`${group[k]}: ${messageOf(r.reason)}`)));
  }
  return { answers, errors };
}

export function registerGithubProjectRoutes(app: express.Express, { github, githubSignedIn, loadProject, canStart, launch }: Shared): void {
  const signedIn = async (res: express.Response): Promise<boolean> => {
    if (await githubSignedIn()) return true;
    fail(res, 412, 'Connect GitHub first: open Settings > GitHub login and sign in.');
    return false;
  };

  app.get('/api/github/repositories', async (_req, res) => {
    if (!(await signedIn(res))) return;
    try {
      res.json({ repositories: (await github.listRepositories()).filter((r) => !r.archived) });
    } catch (e) {
      fail(res, 502, messageOf(e));
    }
  });

  app.get('/api/projects/:id/branches', async (req, res) => {
    const p = loadProject(req, res);
    if (!p || !(await signedIn(res))) return;
    const { answers, errors } = await forEachRepository(p.repositories, (repo) => github.listBranches(repo));
    res.json({ byRepository: Object.fromEntries(answers.map((a) => [a.repo, a.answer])), branches: [...new Set(answers.flatMap((a) => a.answer))].sort(), errors });
  });

  // Open pull requests into the project's environments.
  app.get('/api/projects/:id/open-pull-requests', async (req, res) => {
    const p = loadProject(req, res);
    if (!p || !(await signedIn(res))) return;
    const { answers, errors } = await forEachRepository(p.repositories, (repo) => github.listOpenPullRequests(repo));
    const all = answers.flatMap((a) => a.answer.map((pr) => ({ ...pr, repository: a.repo })));
    const pullRequests = all.filter((pr) => p.branches.includes(pr.target));
    res.json({ pullRequests, elsewhere: all.length - pullRequests.length, errors });
  });

  // Which of them have conflicts. Asked separately: GitHub can need a few seconds, and the list doesn't wait for it.
  app.get('/api/projects/:id/conflicts', async (req, res) => {
    const p = loadProject(req, res);
    if (!p || !(await signedIn(res))) return;
    const { answers } = await forEachRepository(p.repositories, (repo) => github.listConflicts(repo));
    res.json({ conflicts: answers.flatMap((a) => a.answer.conflicting.map((n) => `${a.repo}#${n}`)), undecided: answers.some((a) => a.answer.undecided) });
  });

  /** The list in the request, checked; sends the error and returns null when something is wrong. */
  const readItems = <T>(req: express.Request, res: express.Response, read: (raw: Record<string, unknown>) => T | string, key: (item: T) => string): T[] | null => {
    const raw: unknown[] = Array.isArray(req.body?.items) ? req.body.items : [];
    if (raw.length === 0) return fail(res, 400, 'Add at least one pull request.'), null;
    if (raw.length > MAX_ITEMS) return fail(res, 400, `At most ${MAX_ITEMS} pull requests at a time.`), null;
    const items: T[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
      const item = read((r ?? {}) as Record<string, unknown>);
      if (typeof item === 'string') return fail(res, 400, item), null;
      if (seen.has(key(item))) return fail(res, 400, `${key(item)} is in the list twice.`), null;
      seen.add(key(item));
      items.push(item);
    }
    return items;
  };

  const readTarget = (p: Project, value: unknown): { target: string } | { error: string } => {
    const target = text(value);
    return p.branches.includes(target) ? { target } : { error: `The target must be one of this project's environment branches: ${p.branches.join(', ')}.` };
  };

  const context = (run: MergeRun, log: RunContext['log'], signal: AbortSignal): RunContext => ({ github, log, signal, save: () => saveMergeRun(run) });
  const targetsOf = (items: { target: string }[]) => [...new Set(items.map((i) => i.target))].join(', ');

  // Create pull requests; with `merge`, also merge each one before the next is created.
  app.post('/api/projects/:id/pull-requests', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const items = readItems(
      req,
      res,
      (raw) => {
        const repository = text(raw['repository']);
        const source = text(raw['sourceBranch']);
        const target = readTarget(p, raw['targetBranch']);
        if (!p.repositories.includes(repository)) return 'Choose one of the project repositories for each pull request.';
        if (!isValidBranchName(source)) return `"${source || '(empty)'}" is not a valid source branch.`;
        if ('error' in target) return target.error;
        if (source === target.target) return `Source and target are both "${source}".`;
        return { repository, source, target: target.target };
      },
      (i) => `${i.repository}: ${i.source} → ${i.target}`
    );
    if (!items || !(await canStart(p, res))) return;
    const merge = req.body?.merge === true;

    launch(p, res, { kind: merge ? 'create_merge' : 'pull_requests', sources: items.map((i) => i.source), targetBranch: targetsOf(items) }, async (run, logFor, signal) => {
      for (const it of items) {
        if (signal.aborted) return false;
        const result = newResult(it.repository, it.source, it.target);
        const ctx = context(run, logFor(result.repo), signal);
        run.results.push(result);
        ctx.save();
        await guarded(result, ctx, async () => {
          if (!(await createPullRequest(it.repository, result, ctx))) return;
          if (!merge) result.status = 'pr_opened';
          else await mergePullRequest(it.repository, result, { justCreated: true }, ctx);
        });
      }
      return run.results.every((r) => r.status === 'pr_opened' || r.status === 'merged' || r.status === 'up_to_date');
    });
  });

  // Merge pull requests that exist, in the order given.
  app.post('/api/projects/:id/merges', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const items = readItems(
      req,
      res,
      (raw) => {
        const repository = text(raw['repository']);
        const number = Number(raw['number']);
        const target = readTarget(p, raw['targetBranch']);
        if (!p.repositories.includes(repository)) return 'Choose pull requests of this project\'s repositories.';
        if (!Number.isSafeInteger(number) || number < 1) return 'That is not a pull request number.';
        if ('error' in target) return target.error;
        return { repository, number, target: target.target };
      },
      (i) => `${i.repository}#${i.number}`
    );
    if (!items || !(await canStart(p, res))) return;

    launch(p, res, { kind: 'merge_prs', sources: items.map((i) => `${i.repository}#${i.number}`), targetBranch: targetsOf(items) }, async (run, logFor, signal) => {
      for (const it of items) {
        if (signal.aborted) return false;
        const result = { ...newResult(it.repository, `${it.repository}#${it.number}`, it.target), prNumber: it.number, prUrl: `https://github.com/${it.repository}/pull/${it.number}` };
        const ctx = context(run, logFor(result.repo), signal);
        run.results.push(result);
        ctx.save();
        await guarded(result, ctx, () => mergePullRequest(it.repository, result, { justCreated: false }, ctx));
      }
      return run.results.every((r) => r.status === 'merged');
    });
  });
}
