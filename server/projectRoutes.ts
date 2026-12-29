/** Projects, the GitHub sign-in, and the runs: starting, following and cancelling them. */
import crypto from 'node:crypto';
import type express from 'express';
import { isValidBranchName } from '../src/lib/branchNames.ts';
import { cancelGithubLogin, ghGithub, githubLoginStatus, githubLogout, startGithubLogin, type GithubLoginStatus } from './githubCli.ts';
import { isRepositoryName, registerGithubProjectRoutes } from './githubProjectRoutes.ts';
import type { GithubApi } from './githubRuns.ts';
import {
  createProject,
  deleteProject,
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
  type RunKind,
} from './projectStore.ts';

function str(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function fail(res: express.Response, status: number, error: string): void {
  res.status(status).json({ error });
}

// ---------------------------------------------------------------- GitHub access

export const GITHUB_LOGIN_REQUIRED_MESSAGE =
  'Connect GitHub first: open Settings > GitHub login and sign in. MergeFalcon works with your pull requests through it.';

// ---------------------------------------------------------------- routes

export interface ProjectRouteDeps {
  /** Tests and demo: replaces the sign-in with a fixed answer, so gh is never used. */
  githubSignedIn?: () => boolean;
  /** Tests and demo: replaces GitHub. */
  github?: GithubApi;
}

const activeRuns = new Set<string>();
/** Runs in progress by id, so they can be cancelled. */
const cancels = new Map<string, AbortController>();

export function registerProjectRoutes(app: express.Express, deps: ProjectRouteDeps = {}): void {
  const github = deps.github ?? ghGithub;
  const withStatus = (p: Project) => ({ ...p, missing: missingConfiguration(p) });
  const fixedSignIn = deps.githubSignedIn;
  const githubStatus = async (): Promise<GithubLoginStatus> =>
    fixedSignIn
      ? { state: fixedSignIn() ? 'signed_in' : 'signed_out', username: null, error: null, installed: true, code: null, verifyUrl: '', demo: true }
      : githubLoginStatus();
  const githubSignedIn = async () => (await githubStatus()).state === 'signed_in';
  const noRealSignIn = (res: express.Response) => (fixedSignIn ? (fail(res, 409, 'The GitHub sign-in is not used in demo mode.'), true) : false);
  markInterruptedRuns();

  // --- GitHub login (Settings > GitHub login) ---
  app.get('/api/github-login', async (_req, res) => {
    res.json(await githubStatus());
  });

  app.post('/api/github-login', async (_req, res) => {
    if (noRealSignIn(res)) return;
    startGithubLogin();
    res.status(202).json(await githubLoginStatus());
  });

  app.post('/api/github-login/cancel', async (_req, res) => {
    if (noRealSignIn(res)) return;
    cancelGithubLogin();
    res.json(await githubLoginStatus());
  });

  app.post('/api/github-logout', async (_req, res) => {
    if (noRealSignIn(res)) return;
    if (activeRuns.size > 0) return fail(res, 409, 'A merge is running. Sign out when it finishes.');
    try {
      await githubLogout();
      res.json(await githubLoginStatus());
    } catch (e) {
      fail(res, 500, e instanceof Error ? e.message : 'Sign out failed.');
    }
  });

  // --- One summary for the app shell: is GitHub connected ---
  app.get('/api/github-status', async (_req, res) => {
    const { state, username, demo } = await githubStatus();
    res.json({ connected: state === 'signed_in', username, demo });
  });

  const loadProject = (req: express.Request, res: express.Response): Project | null => {
    const p = getProject(String(req.params['id']));
    if (!p) fail(res, 404, 'Project not found.');
    return p;
  };

  app.get('/api/projects', (_req, res) => {
    res.json({ projects: listProjects().map(withStatus) });
  });

  app.post('/api/projects', (req, res) => {
    const name = str(req.body?.name, 100);
    if (!name) return fail(res, 400, 'Project name is required.');
    res.status(201).json({ project: withStatus(createProject(name)) });
  });

  app.get('/api/projects/:id', (req, res) => {
    const p = loadProject(req, res);
    if (p) res.json({ project: withStatus(p) });
  });

  app.put('/api/projects/:id', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const next: Project = { ...p };

    if ('name' in body) {
      next.name = str(body['name'], 100);
      if (!next.name) return fail(res, 400, 'Project name is required.');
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
      const names = [...new Set((body['repositories'] as unknown[]).map((r) => str(r, 200)).filter(Boolean))];
      if (names.length > 30) return fail(res, 400, 'At most 30 repositories per project.');
      const known = new Set(p.repositories);
      const repositories: string[] = [];
      for (const name of names) {
        if (!isRepositoryName(name)) return fail(res, 400, `"${name}" is not a GitHub repository. Write it as owner/name.`);
        let fullName = name;
        if (!known.has(name)) {
          if (!(await githubSignedIn())) return fail(res, 412, GITHUB_LOGIN_REQUIRED_MESSAGE);
          try {
            const found = await github.getRepository(name);
            if (!found) return fail(res, 400, `Your GitHub account can't open ${name}. Check the name and your access.`);
            fullName = found.fullName;
          } catch (e) {
            return fail(res, 502, e instanceof Error ? e.message : 'GitHub could not be reached.');
          }
        }
        if (!repositories.includes(fullName)) repositories.push(fullName);
      }
      next.repositories = repositories;
    }

    res.json({ project: withStatus(saveProject(next)) });
  });

  app.delete('/api/projects/:id', (req, res) => {
    if (activeRuns.has(String(req.params['id']))) return fail(res, 409, 'A merge is running for this project.');
    if (!deleteProject(String(req.params['id']))) return fail(res, 404, 'Project not found.');
    res.json({ ok: true });
  });

  app.get('/api/projects/:id/merge-readiness', async (req, res) => {
    const p = loadProject(req, res);
    if (!p) return;
    const { state, username } = await githubStatus();
    res.json({
      missing: missingConfiguration(p),
      github: { signedIn: state === 'signed_in', username },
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

  /** Shared checks; sends the error and returns false when the run can't start. */
  const canStart = async (p: Project, res: express.Response): Promise<boolean> => {
    const missing = missingConfiguration(p);
    if (missing.length) return fail(res, 400, `Finish the project setup first: ${missing.join(', ')}.`), false;
    if (activeRuns.has(p.id)) return fail(res, 409, 'Something is already running for this project. Wait for it to finish.'), false;
    if (!(await githubSignedIn())) return fail(res, 412, GITHUB_LOGIN_REQUIRED_MESSAGE), false;
    return true;
  };

  /** Creates the run, answers 202, and runs `work` in the background. `work` returns whether everything succeeded. */
  const launch = (
    p: Project,
    res: express.Response,
    init: { kind: RunKind; sources: string[]; targetBranch: string },
    work: (run: MergeRun, logFor: (repo: string) => (level: MergeStep['level'], message: string) => void, signal: AbortSignal) => Promise<boolean>
  ) => {
    // Checked again: another request may have started while this one asked GitHub who is signed in.
    if (activeRuns.has(p.id)) return fail(res, 409, 'Something is already running for this project. Wait for it to finish.');
    const run: MergeRun = {
      id: crypto.randomUUID(),
      projectId: p.id,
      kind: init.kind,
      sources: init.sources,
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

  registerGithubProjectRoutes(app, { github, githubSignedIn, loadProject, canStart, launch });
}
