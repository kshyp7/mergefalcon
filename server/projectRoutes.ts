import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { getActiveAiStatus, runDynamicStructuredAi } from './aiProvider.ts';
import {
  cleanupResolutionBranches,
  discoverRepositories,
  git,
  parseGithubRemote,
  isValidBranchName,
  listRemoteBranches,
  mergeRepository,
  openPullRequest,
  parseSourceSpec,
  resolveRepoPath,
  reviewRepository,
  sourceLabel,
  type MergeAi,
  type MergeStack,
  type PullRequestProvider,
  type SourceSpec,
} from './gitMerge.ts';
import {
  cancelGithubLogin,
  commentOnPullRequest,
  ensurePullRequest,
  findOpenPullRequest,
  githubLoginStatus,
  githubLogout,
  isGithubBrowserBusy,
  isGithubSignedIn,
  isPullRequestMerged,
  listOpenPullRequests,
  pullRequestTarget,
  startGithubLogin,
} from './githubBrowser.ts';
import { githubTokenStatus, hasGithubToken, refreshGithubTokenUser, removeGithubToken, saveGithubToken, tokenPullRequests } from './githubToken.ts';
import {
  FAMILIARITY_LEVELS,
  TEAM_ROLES,
  createProject,
  deleteProject,
  effectiveMergeMode,
  getMergeRun,
  getProject,
  listMergeRuns,
  listProjects,
  markInterruptedRuns,
  missingConfiguration,
  saveMergeRun,
  saveProject,
  type MergeRun,
  type MergeStep,
  type Project,
  type RepoMergeResult,
  type ReviewFinding,
  type RunKind,
  type TeamRole,
} from './projectStore.ts';

function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function fail(res: express.Response, status: number, error: string): void {
  res.status(status).json({ error });
}

/** Absolute, existing directory; `~` expands to the home folder. */
export function normalizeProjectPath(input: string): string {
  let p = input.trim();
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) throw new Error('Project path must be a full path, for example /Users/you/code/my-app.');
  p = path.resolve(p);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch {
    throw new Error(`Folder not found: ${p}`);
  }
  if (!stat.isDirectory()) throw new Error(`Not a folder: ${p}`);
  return p;
}

function withStatus(p: Project) {
  return { ...p, missing: missingConfiguration(p) };
}

/** Masks common secret formats before anything is sent to the AI. */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AKIA_REDACTED')
    .replace(/\b(?:AIza[0-9A-Za-z_-]{30,}|sk-(?:proj-|live-|ant-)?[0-9A-Za-z_-]{20,}|gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/g, '[REDACTED_KEY]');
}

function projectContext(p: Project): string {
  return [
    `Project: ${p.name}`,
    `Tech stack: ${p.techStack || 'unknown'}`,
    p.familiarity ? `Team familiarity with this stack: ${p.familiarity}${p.familiarity === 'Unfamiliar' ? ' (be conservative: prefer keeping both sides and flag anything uncertain with lower confidence)' : ''}` : '',
    p.description ? `Description: ${p.description.slice(0, 3000)}` : '',
  ].filter(Boolean).join('\n');
}

// ---------------------------------------------------------------- AI used by the merge

const aiForMerge: MergeAi = {
  async summarizeChanges(ctx) {
    const out = await runDynamicStructuredAi(
      'You are a senior engineer reviewing a branch before it is merged. Summarise what the changes do and flag risks. Be concise and concrete.',
      `${ctx.projectContext}\n\nMERGING ${ctx.sourceBranch} INTO ${ctx.targetBranch}\n\nCOMMITS:\n${ctx.commits.join('\n')}\n\nDIFF STAT:\n${ctx.diffStat}\n\nDIFF (may be truncated):\n${redactSecrets(ctx.diff)}`,
      {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '2-4 sentences: what the source branch changes and why' },
          risks: { type: 'array', items: { type: 'string' } },
        },
        required: ['summary', 'risks'],
      }
    );
    const risks = Array.isArray(out['risks']) ? (out['risks'] as unknown[]).map(String).filter(Boolean) : [];
    return `${String(out['summary'] ?? '').trim()}${risks.length ? `\n\nRisks to check:\n${risks.map((r) => `- ${r}`).join('\n')}` : ''}`;
  },

  async reviewChanges(ctx) {
    const out = await runDynamicStructuredAi(
      [
        'You are a principal engineer reviewing a pull request before it is merged.',
        'Find real problems: bugs, broken edge cases, security issues, data loss, performance traps, breaking API changes, missing error handling, and missing tests for risky logic.',
        'Do not report style nits or praise. Every finding must point at something concrete in the diff. If the diff looks fine, return no findings and verdict Approve.',
        'Use the project description to judge what must not break.',
      ].join('\n'),
      [
        ctx.projectContext,
        `REVIEWING ${ctx.sourceBranch} INTO ${ctx.targetBranch}`,
        `COMMITS:\n${ctx.commits.join('\n')}`,
        `DIFF STAT:\n${ctx.diffStat}`,
        `DIFF${ctx.truncated ? ' (truncated: review only what is shown)' : ''}:\n${redactSecrets(ctx.diff)}`,
      ].join('\n\n'),
      {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['Approve', 'Comment', 'Request changes'] },
          summary: { type: 'string', description: '2-4 sentences: what the change does and the overall assessment' },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                severity: { type: 'string', enum: ['High', 'Medium', 'Low'] },
                file: { type: 'string' },
                line: { type: 'string', description: 'Line or range in the new file, or empty' },
                title: { type: 'string' },
                detail: { type: 'string', description: 'What is wrong and what happens because of it' },
                suggestion: { type: 'string', description: 'How to fix it, or empty' },
              },
              required: ['severity', 'file', 'line', 'title', 'detail', 'suggestion'],
            },
          },
        },
        required: ['verdict', 'summary', 'findings'],
      },
      'medium'
    );
    const verdicts = ['Approve', 'Comment', 'Request changes'] as const;
    const severities = ['High', 'Medium', 'Low'] as const;
    const verdict = verdicts.find((v) => v === out['verdict']) ?? 'Comment';
    const findings: ReviewFinding[] = (Array.isArray(out['findings']) ? (out['findings'] as Record<string, unknown>[]) : [])
      .slice(0, 50)
      .map((f) => ({
        severity: severities.find((x) => x === f?.['severity']) ?? 'Medium',
        file: String(f?.['file'] ?? ''),
        line: String(f?.['line'] ?? ''),
        title: String(f?.['title'] ?? '').trim() || 'Finding',
        detail: String(f?.['detail'] ?? ''),
        suggestion: String(f?.['suggestion'] ?? ''),
      }));
    const rank = { High: 0, Medium: 1, Low: 2 };
    findings.sort((a, b) => rank[a.severity] - rank[b.severity]);
    return { verdict, summary: String(out['summary'] ?? '').trim(), findings };
  },

  async resolveConflict(ctx) {
    const section = (label: string, body: string | null) => `--- ${label} ---\n${body === null ? '(file did not exist)' : redactSecrets(body)}`;
    const out = await runDynamicStructuredAi(
      [
        'You resolve git merge conflicts. You get one file: the common ancestor (BASE), the TARGET branch version, the SOURCE branch version, and the file with conflict markers, plus the commit messages each branch made to this file.',
        'Work out what each branch meant to achieve and produce the merged file that keeps BOTH intents working.',
        'Rules: return the COMPLETE file content, not a snippet. No conflict markers (<<<<<<<, =======, >>>>>>>). Do not drop functionality from either side unless one side clearly removed it on purpose. Keep the file\'s existing style and formatting. Do not add commentary inside the code.',
      ].join('\n'),
      [
        ctx.projectContext,
        `FILE: ${ctx.file}`,
        `TARGET BRANCH: ${ctx.targetBranch} (receiving the merge)`,
        `SOURCE BRANCH: ${ctx.sourceBranch} (being merged in)`,
        `TARGET commits touching this file:\n${ctx.targetCommits.join('\n') || '(none listed)'}`,
        `SOURCE commits touching this file:\n${ctx.sourceCommits.join('\n') || '(none listed)'}`,
        section('BASE', ctx.base),
        section(`TARGET (${ctx.targetBranch})`, ctx.target),
        section(`SOURCE (${ctx.sourceBranch})`, ctx.source),
        section('CONFLICTED FILE', ctx.conflicted),
      ].join('\n\n'),
      {
        type: 'object',
        properties: {
          targetIntent: { type: 'string', description: 'What the target branch changed in this file and why' },
          sourceIntent: { type: 'string', description: 'What the source branch changed in this file and why' },
          resolvedContent: { type: 'string', description: 'The complete merged file with no conflict markers' },
          explanation: { type: 'string', description: 'One or two sentences on how both intents were kept' },
          confidence: { type: 'string', enum: ['High', 'Medium', 'Low'] },
        },
        required: ['targetIntent', 'sourceIntent', 'resolvedContent', 'explanation', 'confidence'],
      },
      'medium'
    );
    const resolvedContent = out['resolvedContent'];
    if (typeof resolvedContent !== 'string' || !resolvedContent.trim()) {
      throw new Error(`AI returned no merged content for ${ctx.file}.`);
    }
    const intents = [out['targetIntent'], out['sourceIntent']].map((v) => String(v ?? '').trim()).filter(Boolean);
    return {
      resolvedContent,
      explanation: [String(out['explanation'] ?? '').trim(), ...intents.map((t, i) => `${i === 0 ? 'Target' : 'Source'}: ${t}`)].filter(Boolean).join('\n'),
      confidence: String(out['confidence'] ?? 'Medium'),
    };
  },
};

// ---------------------------------------------------------------- GitHub access

/** Pull requests are opened in the signed-in MergeFalcon GitHub window (Playwright). */
const browserPullRequests: PullRequestProvider = {
  ensurePullRequest: (p) => ensurePullRequest(p),
  isMerged: (owner, repo, number) => isPullRequestMerged(owner, repo, number),
  findOpenPullRequest: (owner, repo, source, target) => findOpenPullRequest(owner, repo, source, target),
  commentOnPullRequest: (owner, repo, number, body) => commentOnPullRequest(owner, repo, number, body),
  listOpenPullRequests: (owner, repo, target) => listOpenPullRequests(owner, repo, target),
  pullRequestTarget: (owner, repo, number) => pullRequestTarget(owner, repo, number),
};

export const GITHUB_LOGIN_REQUIRED_MESSAGE =
  'Connect GitHub first: open Settings > GitHub login and sign in, or save a GitHub token. MergeFalcon needs it to open the pull request for every merge.';

// ---------------------------------------------------------------- routes

export interface ProjectRouteDeps {
  /** Test hook: replaces the AI used for merges. */
  mergeAi?: () => MergeAi | null;
  /** Test hook: replaces the GitHub pull request opener. */
  pullRequests?: PullRequestProvider;
  /** Test hook: replaces the "signed in to GitHub" check. */
  githubSignedIn?: () => boolean;
}

const activeRuns = new Set<string>();
/** Runs in progress by id, so they can be cancelled. */
const cancels = new Map<string, AbortController>();

/** Team members asked to review pull requests MergeFalcon opens (those with a GitHub username). */
function reviewersOf(p: Project): string[] {
  const roles = new Set(['Owner', 'Developer', 'QA', 'DevOps']);
  return [...new Set(p.team.filter((m) => m.github && roles.has(m.role)).map((m) => m.github as string))].slice(0, 10);
}

export function registerProjectRoutes(app: express.Express, deps: ProjectRouteDeps = {}): void {
  const githubSignedIn = deps.githubSignedIn ?? (() => hasGithubToken() || isGithubSignedIn());
  /** A saved token wins over the browser login: it is faster and limited to what the token allows. */
  const githubMethod = (): 'token' | 'browser' | null => (hasGithubToken() ? 'token' : isGithubSignedIn() ? 'browser' : null);
  markInterruptedRuns();

  // --- GitHub login (Settings > GitHub login) ---
  app.get('/api/github-login', (_req, res) => {
    res.json(githubLoginStatus());
  });

  app.post('/api/github-login', (_req, res) => {
    try {
      startGithubLogin();
      res.status(202).json(githubLoginStatus());
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      fail(res, status, e instanceof Error ? e.message : 'Could not open the GitHub window.');
    }
  });

  app.post('/api/github-login/cancel', (_req, res) => {
    cancelGithubLogin();
    res.json(githubLoginStatus());
  });

  app.post('/api/github-logout', async (_req, res) => {
    if (activeRuns.size > 0) return fail(res, 409, 'A merge is running. Sign out when it finishes.');
    try {
      await githubLogout();
      res.json(githubLoginStatus());
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      fail(res, status, e instanceof Error ? e.message : 'Sign out failed.');
    }
  });

  // --- One summary for the app shell: is GitHub connected, and how ---
  app.get('/api/github-status', async (_req, res) => {
    const method = githubMethod();
    const username = method === 'token' ? await refreshGithubTokenUser() : method === 'browser' ? githubLoginStatus().username : null;
    res.json({ connected: githubSignedIn(), method, username });
  });

  // --- GitHub token (alternative to the browser login) ---
  app.get('/api/github-token', async (_req, res) => {
    await refreshGithubTokenUser();
    res.json(githubTokenStatus());
  });

  app.put('/api/github-token', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    try {
      await saveGithubToken(token);
      res.json(githubTokenStatus());
    } catch (e) {
      fail(res, (e as { status?: number }).status ?? 500, e instanceof Error ? e.message : 'Could not save the token.');
    }
  });

  app.delete('/api/github-token', (_req, res) => {
    if (activeRuns.size > 0) return fail(res, 409, 'Something is running. Remove the token when it finishes.');
    removeGithubToken();
    res.json(githubTokenStatus());
  });

  const loadProject = (req: express.Request, res: express.Response): Project | null => {
    const p = getProject(String(req.params['id']));
    if (!p) fail(res, 404, 'Project not found.');
    return p;
  };

  app.get('/api/projects', (_req, res) => {
    res.json({ projects: listProjects().map(withStatus), roles: TEAM_ROLES, familiarity: FAMILIARITY_LEVELS });
  });

  app.post('/api/projects', (req, res) => {
    const name = str(req.body?.name, 100);
    const rawPath = str(req.body?.path, 1000);
    if (!name) return fail(res, 400, 'Project name is required.');
    if (!rawPath) return fail(res, 400, 'Project path is required.');
    let projectPath: string;
    try {
      projectPath = normalizeProjectPath(rawPath);
    } catch (e) {
      return fail(res, 400, e instanceof Error ? e.message : 'Invalid path.');
    }
    res.status(201).json({ project: withStatus(createProject(name, projectPath)) });
  });

  app.get('/api/projects/:id', (req, res) => {
    const p = loadProject(req, res);
    if (p) res.json({ project: withStatus(p), roles: TEAM_ROLES, familiarity: FAMILIARITY_LEVELS });
  });

  app.put('/api/projects/:id', (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const next: Project = { ...p };

    if ('name' in body) {
      next.name = str(body['name'], 100);
      if (!next.name) return fail(res, 400, 'Project name is required.');
    }
    if ('techStack' in body) next.techStack = str(body['techStack'], 300);
    if ('familiarity' in body) {
      const f = str(body['familiarity'], 20);
      if (f && !(FAMILIARITY_LEVELS as readonly string[]).includes(f)) return fail(res, 400, 'Unknown stack familiarity.');
      next.familiarity = f as Project['familiarity'];
    }
    if ('branches' in body) {
      if (!Array.isArray(body['branches'])) return fail(res, 400, 'Branches must be a list.');
      const branches = [...new Set((body['branches'] as unknown[]).map((b) => str(b, 200)).filter(Boolean))];
      const bad = branches.find((b) => !isValidBranchName(b));
      if (bad) return fail(res, 400, `"${bad}" is not a valid branch name.`);
      next.branches = branches.slice(0, 30);
    }
    if ('repositories' in body) {
      if (!Array.isArray(body['repositories'])) return fail(res, 400, 'Repositories must be a list.');
      const repos = [...new Set((body['repositories'] as unknown[]).map((r) => str(r, 500)).filter(Boolean))];
      for (const r of repos) {
        try {
          const abs = resolveRepoPath(p.path, r);
          if (!fs.existsSync(path.join(abs, '.git'))) return fail(res, 400, `"${r}" is not a git repository in the project folder.`);
        } catch (e) {
          return fail(res, 400, e instanceof Error ? e.message : 'Invalid repository.');
        }
      }
      next.repositories = repos.slice(0, 30);
    }
    if ('team' in body) {
      if (!Array.isArray(body['team'])) return fail(res, 400, 'Team must be a list.');
      const team = [];
      for (const raw of (body['team'] as Record<string, unknown>[]).slice(0, 100)) {
        const name = str(raw?.['name'], 100);
        const role = str(raw?.['role'], 20);
        if (!name) return fail(res, 400, 'Each team member needs a name.');
        if (!(TEAM_ROLES as readonly string[]).includes(role)) return fail(res, 400, `Choose a role for ${name}.`);
        const github = str(raw?.['github'], 60).replace(/^@/, '');
        if (github && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(github)) return fail(res, 400, `"${github}" is not a valid GitHub username.`);
        team.push({ id: str(raw?.['id'], 64) || crypto.randomUUID(), name, role: role as TeamRole, ...(github ? { github } : {}) });
      }
      next.team = team;
    }
    if ('description' in body) next.description = str(body['description'], 20_000);
    if ('aiChangeAnalysis' in body) next.aiChangeAnalysis = body['aiChangeAnalysis'] === true;
    if ('mergeMode' in body) {
      if (body['mergeMode'] !== 'review' && body['mergeMode'] !== 'direct') return fail(res, 400, 'Merge mode must be "review" or "direct".');
      next.mergeMode = body['mergeMode'];
    }
    if ('testCommand' in body) {
      const cmd = typeof body['testCommand'] === 'string' ? body['testCommand'].trim() : '';
      if (cmd.length > 500 || /[\r\n]/.test(cmd)) return fail(res, 400, 'The test command must be one line, at most 500 characters.');
      next.testCommand = cmd;
    }

    res.json({ project: withStatus(saveProject(next)) });
  });

  app.delete('/api/projects/:id', (req, res) => {
    if (activeRuns.has(String(req.params['id']))) return fail(res, 409, 'A merge is running for this project.');
    if (!deleteProject(String(req.params['id']))) return fail(res, 404, 'Project not found.');
    res.json({ ok: true });
  });

  app.get('/api/projects/:id/repositories', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    if (!fs.existsSync(p.path)) return fail(res, 400, `The project folder no longer exists: ${p.path}`);
    res.json({ repositories: await discoverRepositories(p.path) });
  });

  app.get('/api/projects/:id/branches', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    try {
      const paths = p.repositories.map((r) => resolveRepoPath(p.path, r));
      res.json({ branches: await listRemoteBranches(paths, req.query['fetch'] === '1') });
    } catch (e) {
      fail(res, 400, e instanceof Error ? e.message : 'Could not list branches.');
    }
  });

  app.get('/api/projects/:id/merge-readiness', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const login = githubLoginStatus();
    res.json({
      missing: missingConfiguration(p),
      ai: getActiveAiStatus(),
      github: {
        signedIn: githubSignedIn(),
        method: githubMethod(),
        username: githubMethod() === 'token' ? githubTokenStatus().username ?? (await refreshGithubTokenUser()) : login.username,
      },
      aiChangeAnalysis: p.aiChangeAnalysis,
      mergeMode: effectiveMergeMode(p),
      testCommand: p.testCommand,
      running: activeRuns.has(p.id),
    });
  });

  app.get('/api/projects/:id/merges', (req, res) => {
    const p = loadProject(req, res);
    if (p) res.json({ runs: listMergeRuns(p.id) });
  });

  app.get('/api/projects/:id/merges/:runId', (req, res) => {
    const run = getMergeRun(String(req.params['id']), String(req.params['runId']));
    if (!run) return fail(res, 404, 'Merge run not found.');
    res.json({ run });
  });

  app.post('/api/projects/:id/merges/:runId/cancel', (req, res) => {
    const run = getMergeRun(String(req.params['id']), String(req.params['runId']));
    if (!run) return fail(res, 404, 'Merge run not found.');
    const controller = cancels.get(run.id);
    if (!controller) return fail(res, 409, 'This run has already finished.');
    controller.abort();
    res.status(202).json({ ok: true });
  });

  // --- runs (merge queue, pull requests, reviews): one at a time per project ---

  const currentAi = (): MergeAi | null => (deps.mergeAi ? deps.mergeAi() : getActiveAiStatus().configured ? aiForMerge : null);
  const pullRequestsIfSignedIn = (): PullRequestProvider | null =>
    githubSignedIn() ? deps.pullRequests ?? (hasGithubToken() ? tokenPullRequests : browserPullRequests) : null;

  // --- open pull requests, to pick from in the merge and review forms ---
  app.get('/api/projects/:id/open-pull-requests', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const provider = pullRequestsIfSignedIn();
    if (!provider) return fail(res, 412, GITHUB_LOGIN_REQUIRED_MESSAGE);
    if (!provider.listOpenPullRequests) return res.json({ pullRequests: [], errors: [] });
    const target = typeof req.query['target'] === 'string' && isValidBranchName(req.query['target']) ? req.query['target'] : undefined;
    const seen = new Set<string>();
    const pullRequests: (Awaited<ReturnType<NonNullable<PullRequestProvider['listOpenPullRequests']>>>[number] & { repository: string })[] = [];
    const errors: string[] = [];
    for (const rel of p.repositories) {
      let gh: { owner: string; repo: string } | null = null;
      try {
        const remote = await git(resolveRepoPath(p.path, rel), ['config', '--get', 'remote.origin.url']);
        gh = parseGithubRemote(remote.stdout.trim());
      } catch {
        gh = null;
      }
      if (!gh || seen.has(`${gh.owner}/${gh.repo}`)) continue;
      seen.add(`${gh.owner}/${gh.repo}`);
      try {
        for (const pr of await provider.listOpenPullRequests(gh.owner, gh.repo, target)) pullRequests.push({ ...pr, repository: rel });
      } catch (e) {
        errors.push(`${rel}: ${e instanceof Error ? e.message : 'could not list pull requests'}`);
      }
    }
    res.json({ pullRequests, errors });
  });

  // --- remove mergefalcon/* branches whose work is already in an environment branch ---
  app.post('/api/projects/:id/cleanup-branches', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    if (activeRuns.has(p.id)) return fail(res, 409, 'Something is already running for this project. Wait for it to finish.');
    const dryRun = req.body?.dryRun !== false;
    activeRuns.add(p.id);
    try {
      const results = [];
      for (const rel of p.repositories) {
        results.push({ repository: rel, ...(await cleanupResolutionBranches(resolveRepoPath(p.path, rel), p.branches, dryRun)) });
      }
      res.json({ dryRun, results });
    } catch (e) {
      fail(res, 500, e instanceof Error ? e.message : 'Clean up failed.');
    } finally {
      activeRuns.delete(p.id);
    }
  });

  const setupDone = (p: Project, res: express.Response): boolean => {
    const missing = missingConfiguration(p);
    if (missing.length) return fail(res, 400, `Finish the project setup first: ${missing.join(', ')}.`), false;
    return true;
  };

  /** Shared checks; sends the error and returns false when the run can't start. */
  const canStart = (p: Project, res: express.Response, needsGithub: boolean): boolean => {
    const missing = missingConfiguration(p);
    if (missing.length) return fail(res, 400, `Finish the project setup first: ${missing.join(', ')}.`), false;
    if (activeRuns.has(p.id)) return fail(res, 409, 'Something is already running for this project. Wait for it to finish.'), false;
    if (needsGithub && !githubSignedIn()) return fail(res, 412, GITHUB_LOGIN_REQUIRED_MESSAGE), false;
    if (needsGithub && !deps.pullRequests && !hasGithubToken() && isGithubBrowserBusy()) {
      return fail(res, 409, 'The GitHub window is busy (sign-in in progress). Finish signing in, then try again.'), false;
    }
    return true;
  };

  /** Parses `sources` (or the older single `sourceBranch`): branch names or GitHub pull request links. */
  const readSources = (body: Record<string, unknown>, target: string): { specs: SourceSpec[] } | { error: string } => {
    const raw = Array.isArray(body['sources']) ? (body['sources'] as unknown[]) : body['sourceBranch'] ? [body['sourceBranch']] : [];
    const texts = [...new Set(raw.map((x) => str(x, 300)).filter(Boolean))];
    if (texts.length === 0) return { error: 'Add at least one source branch or pull request link.' };
    if (texts.length > 30) return { error: 'At most 30 sources per run.' };
    const specs: SourceSpec[] = [];
    for (const t of texts) {
      const spec = parseSourceSpec(t);
      if (!spec) return { error: `"${t}" is not a branch name or a GitHub pull request link.` };
      if (spec.kind === 'branch' && spec.branch === target) return { error: 'Source and target must be different branches.' };
      specs.push(spec);
    }
    return { specs };
  };

  const readTarget = (p: Project, value: unknown, res: express.Response): string | null => {
    const target = str(value, 200);
    if (!isValidBranchName(target)) return fail(res, 400, 'Choose a valid target branch.'), null;
    if (!p.branches.includes(target)) {
      return fail(res, 400, `The target must be one of this project's environment branches: ${p.branches.join(', ')}.`), null;
    }
    return target;
  };

  const repoEntries = (p: Project, only?: string) =>
    p.repositories
      .filter((rel) => !only || rel === only)
      .map((rel) => ({ rel, label: rel === '.' ? path.basename(p.path) : rel, abs: resolveRepoPath(p.path, rel) }));

  /** Creates the run, answers 202, and runs `work` in the background. `work` returns whether everything succeeded. */
  const launch = (
    p: Project,
    res: express.Response,
    init: { kind: RunKind; sources: string[]; targetBranch: string; onFailure?: 'stop' | 'skip' },
    work: (run: MergeRun, logFor: (repo: string) => (level: MergeStep['level'], message: string) => void, signal: AbortSignal) => Promise<boolean>
  ) => {
    const run: MergeRun = {
      id: crypto.randomUUID(),
      projectId: p.id,
      kind: init.kind,
      sources: init.sources,
      onFailure: init.onFailure,
      sourceBranch: init.sources.join(', '),
      targetBranch: init.targetBranch,
      status: 'running',
      steps: [],
      results: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    const controller = new AbortController();
    activeRuns.add(p.id);
    cancels.set(run.id, controller);
    saveMergeRun(run);
    res.status(202).json({ run });
    const logFor = (repo: string) => (level: MergeStep['level'], message: string) => {
      run.steps.push({ at: new Date().toISOString(), repo, level, message });
      saveMergeRun(run);
    };
    controller.signal.addEventListener('abort', () => logFor('')('warning', 'Cancelling…'), { once: true });
    void (async () => {
      try {
        run.status = (await work(run, logFor, controller.signal)) ? 'succeeded' : 'failed';
      } catch (e) {
        run.status = 'failed';
        logFor('')('error', e instanceof Error ? e.message : 'The run failed');
      } finally {
        cancels.delete(run.id);
        if (controller.signal.aborted && run.status === 'failed') run.cancelled = true;
        run.finishedAt = new Date().toISOString();
        saveMergeRun(run);
        activeRuns.delete(p.id);
      }
    })();
  };

  /** Runs one source over the repositories; false when it failed or wasn't found anywhere. */
  const overRepos = async (
    run: MergeRun,
    p: Project,
    spec: SourceSpec,
    logFor: (repo: string) => (level: MergeStep['level'], message: string) => void,
    each: (repo: { label: string; abs: string }, log: (level: MergeStep['level'], message: string) => void) => Promise<RepoMergeResult>,
    signal: AbortSignal,
    only?: string
  ): Promise<boolean> => {
    const results: RepoMergeResult[] = [];
    for (const repo of repoEntries(p, only)) {
      if (signal.aborted) return false;
      const r = await each(repo, logFor(repo.label));
      results.push(r);
      run.results.push(r);
      saveMergeRun(run);
    }
    if (results.length > 0 && results.every((r) => r.status === 'skipped')) {
      logFor('')('error', `${sourceLabel(spec)} was not found in any selected repository.`);
      return false;
    }
    return !results.some((r) => r.status === 'failed');
  };

  // Merge queue: each source in order, merged into the target across the repositories.
  app.post('/api/projects/:id/merges', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!setupDone(p, res)) return;
    const target = readTarget(p, body['targetBranch'], res);
    if (!target) return;
    const parsed = readSources(body, target);
    if ('error' in parsed) return fail(res, 400, parsed.error);
    const onFailure = body['onFailure'] === 'skip' ? 'skip' : 'stop';
    // A merge always comes with a pull request: not signed in to GitHub, no merge.
    if (!canStart(p, res, true)) return;

    const ai = currentAi();
    const pullRequests = pullRequestsIfSignedIn();
    const specs = parsed.specs;
    const mode = effectiveMergeMode(p);
    launch(p, res, { kind: 'merge', sources: specs.map(sourceLabel), targetBranch: target, onFailure }, async (run, logFor, signal) => {
      let allOk = true;
      const stacks = new Map<string, MergeStack>(p.repositories.map((rel) => [resolveRepoPath(p.path, rel), { commit: null, sources: [] }]));
      logFor('')('info', mode === 'review'
        ? `Human approval mode: nothing is pushed to ${target}. Clean merges wait on their pull request; AI-resolved conflicts get a new pull request for you to review.`
        : p.mergeMode === 'direct'
          ? `Direct mode: merges are pushed to ${target}.`
          : `Human approval mode.`);
      if (p.mergeMode === 'direct' && mode === 'review') logFor('')('warning', 'Stack familiarity is "Unfamiliar", so direct pushes are turned off: a person approves every merge.');
      for (const [i, spec] of specs.entries()) {
        if (signal.aborted) {
          logFor('')('warning', `Cancelled: ${specs.length - i} remaining source(s) were not merged.`);
          return false;
        }
        if (specs.length > 1) logFor('')('info', `Source ${i + 1} of ${specs.length}: ${sourceLabel(spec)} → ${target}`);
        const ok = await overRepos(run, p, spec, logFor, (repo, log) =>
          mergeRepository({
            repoPath: repo.abs, repoLabel: repo.label, source: spec, targetBranch: target, projectContext: projectContext(p),
            ai, aiAnalysis: p.aiChangeAnalysis, pullRequests, log,
            signal, mode, stack: stacks.get(repo.abs), testCommand: p.testCommand, reviewers: reviewersOf(p),
          }), signal
        );
        allOk &&= ok;
        if (!ok && !signal.aborted && onFailure === 'stop' && i < specs.length - 1) {
          logFor('')('error', `Stopped: ${specs.length - i - 1} remaining source(s) were not merged. Fix this one and run them again.`);
          break;
        }
      }
      return allOk;
    });
  });

  // Pull requests only: open (or find) one per row. Nothing is merged or pushed.
  app.post('/api/projects/:id/pull-requests', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    if (!setupDone(p, res)) return;
    const rawItems = Array.isArray(req.body?.items) ? (req.body.items as Record<string, unknown>[]) : [];
    if (rawItems.length === 0) return fail(res, 400, 'Add at least one pull request.');
    if (rawItems.length > 20) return fail(res, 400, 'At most 20 pull requests at a time.');
    const items: { repository: string; source: string; target: string }[] = [];
    for (const it of rawItems) {
      const repository = str(it?.['repository'], 500);
      const source = str(it?.['sourceBranch'], 200);
      if (!p.repositories.includes(repository)) return fail(res, 400, 'Choose one of the project repositories for each pull request.');
      if (!isValidBranchName(source)) return fail(res, 400, `"${source || '(empty)'}" is not a valid source branch.`);
      const target = readTarget(p, it?.['targetBranch'], res);
      if (!target) return;
      if (source === target) return fail(res, 400, `Source and target are both "${source}".`);
      items.push({ repository, source, target });
    }
    if (!canStart(p, res, true)) return;

    const ai = currentAi();
    const pullRequests = pullRequestsIfSignedIn();
    const targets = [...new Set(items.map((i) => i.target))].join(', ');
    launch(p, res, { kind: 'pull_requests', sources: items.map((i) => i.source), targetBranch: targets }, async (run, logFor, signal) => {
      let allOk = true;
      for (const it of items) {
        if (signal.aborted) return false;
        const [repo] = repoEntries(p, it.repository);
        const r = await openPullRequest({
          repoPath: repo.abs, repoLabel: repo.label, sourceBranch: it.source, targetBranch: it.target, projectContext: projectContext(p),
          ai, aiAnalysis: p.aiChangeAnalysis, pullRequests, signal, log: logFor(repo.label),
        });
        r.target = it.target;
        run.results.push(r);
        saveMergeRun(run);
        // The user picked this repository, so a missing branch is a failure here.
        if (r.status === 'failed' || r.status === 'skipped') allOk = false;
      }
      return allOk;
    });
  });

  // AI review: nothing is merged or pushed. Optionally posts the review on the open pull request.
  app.post('/api/projects/:id/reviews', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!setupDone(p, res)) return;
    const target = readTarget(p, body['targetBranch'], res);
    if (!target) return;
    const parsed = readSources(body, target);
    if ('error' in parsed) return fail(res, 400, parsed.error);
    const only = str(body['repository'], 500);
    if (only && !p.repositories.includes(only)) return fail(res, 400, 'Choose one of the project repositories.');
    const postComment = body['postComment'] === true;
    const ai = currentAi();
    if (!ai) return fail(res, 412, 'AI review needs an AI provider. Add and activate one in Settings.');
    if (!canStart(p, res, false)) return;

    const pullRequests = postComment ? pullRequestsIfSignedIn() : null;
    const specs = parsed.specs;
    launch(p, res, { kind: 'review', sources: specs.map(sourceLabel), targetBranch: target }, async (run, logFor, signal) => {
      if (postComment && !pullRequests) logFor('')('warning', 'Not signed in to GitHub, so reviews are shown here only. Sign in under Settings > GitHub login to post them.');
      let allOk = true;
      for (const spec of specs) {
        if (signal.aborted) return false;
        if (specs.length > 1) logFor('')('info', `Reviewing ${sourceLabel(spec)} → ${target}`);
        allOk = (await overRepos(run, p, spec, logFor, (repo, log) =>
          reviewRepository({
            repoPath: repo.abs, repoLabel: repo.label, source: spec, targetBranch: target, projectContext: projectContext(p),
            ai, pullRequests, postComment, signal, log,
          }), signal, only || undefined)) && allOk;
      }
      return allOk;
    });
  });
}
