/**
 * Pull requests, done by GitHub itself through the GitHub CLI: no project folder and no local git.
 * Creates pull requests, merges them one after another, or both. A pull request that has
 * conflicts, or that GitHub's rules hold back, is reported and left alone; the rest continue.
 */
import type { MergeStep, RepoMergeResult } from './projectStore.ts';

class RunCancelledError extends Error {
  constructor() {
    super('You cancelled this run.');
  }
}

export interface GithubRepository {
  /** "owner/name" */
  fullName: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  /** Whether this account may merge here. */
  canPush: boolean;
  /** How the repository allows pull requests to be merged, best first. */
  mergeMethods: ('merge' | 'squash' | 'rebase')[];
}

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  author: string;
  source: string;
  target: string;
  draft: boolean;
}

export interface PullRequestState extends PullRequest {
  open: boolean;
  merged: boolean;
  /** null while GitHub is still working it out. */
  mergeable: boolean | null;
  /** GitHub's mergeable_state: clean, dirty, blocked, behind, unstable, draft, has_hooks, unknown. */
  state: string;
  headSha: string;
}

export interface PullRequestChecks {
  checks: 'passed' | 'failed' | 'running' | 'none';
  review: 'required' | 'changes_requested' | 'ok';
}

/** What MergeFalcon needs from GitHub. `repo` is always "owner/name". */
export interface GithubApi {
  listRepositories(): Promise<GithubRepository[]>;
  getRepository(repo: string): Promise<GithubRepository | null>;
  listBranches(repo: string): Promise<string[]>;
  listOpenPullRequests(repo: string): Promise<PullRequest[]>;
  /** Numbers of the open pull requests with conflicts; `undecided` while GitHub is still working some out. */
  listConflicts(repo: string): Promise<{ conflicting: number[]; undecided: boolean }>;
  /** What source adds to target; null when one of the branches doesn't exist. */
  compare(repo: string, source: string, target: string): Promise<{ ahead: number; commits: string[]; files: string[] } | null>;
  findOpenPullRequest(repo: string, source: string, target: string): Promise<{ number: number; url: string } | null>;
  createPullRequest(repo: string, p: { source: string; target: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  readPullRequest(repo: string, number: number): Promise<PullRequestState>;
  readChecks(repo: string, number: number): Promise<PullRequestChecks>;
  /** `refused` holds GitHub's own words when it said no. */
  mergePullRequest(repo: string, number: number, method: GithubRepository['mergeMethods'][number], headSha: string): Promise<{ commit: string } | { refused: string }>;
}

type Log = (level: MergeStep['level'], message: string) => void;

export interface RunContext {
  github: GithubApi;
  log: Log;
  signal: AbortSignal;
  /** Saves the run, so the page can follow along. */
  save: () => void;
}

/** One step of waiting for GitHub; everything below is counted in these. */
const pollMs = () => Number(process.env['MERGEFALCON_POLL_MS']) || 2000;
const MAX_CHECK_WAIT_MS = 15 * 60_000;

const stopIfCancelled = (signal: AbortSignal) => {
  if (signal.aborted) throw new RunCancelledError();
};

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      if (signal.aborted) reject(new RunCancelledError());
      else resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

export function newResult(repo: string, source: string, target: string): RepoMergeResult {
  return { repo, source, target, status: 'running', stage: 0 };
}

/** Runs one item; whatever goes wrong ends up in its result, never in the next item. */
export async function guarded(result: RepoMergeResult, ctx: RunContext, work: () => Promise<void>): Promise<void> {
  try {
    stopIfCancelled(ctx.signal);
    await work();
  } catch (e) {
    result.status = 'failed';
    result.error = e instanceof Error ? e.message : String(e);
    ctx.log('error', result.error);
  }
  ctx.save();
}

const MAX_LISTED = 50;

/** Commit messages are written by anyone, so they go in a code block: no links, no @mentions. */
function listed(title: string, lines: string[]): string {
  if (lines.length === 0) return '';
  const shown = lines.slice(0, MAX_LISTED).map((l) => l.slice(0, 200).replaceAll('```', "'''"));
  if (lines.length > MAX_LISTED) shown.push(`… and ${lines.length - MAX_LISTED} more`);
  return `**${title}**\n\n\`\`\`\n${shown.join('\n')}\n\`\`\``;
}

/** Opens the pull request, or finds the open one. False when there is nothing to merge. */
export async function createPullRequest(repo: string, result: RepoMergeResult, ctx: RunContext): Promise<boolean> {
  const { github, log } = ctx;
  const source = result.source!;
  const target = result.target!;
  log('info', `Comparing ${source} with ${target}`);
  const existing = await github.findOpenPullRequest(repo, source, target);
  if (existing) {
    Object.assign(result, { prNumber: existing.number, prUrl: existing.url });
    log('success', `Using the open pull request #${existing.number}`);
    return true;
  }
  const diff = await github.compare(repo, source, target);
  if (!diff) throw new Error(`${source} or ${target} does not exist in ${repo} on GitHub. Push the branch first.`);
  if (diff.ahead === 0) {
    result.status = 'up_to_date';
    log('info', `${target} already has everything from ${source}; no pull request is needed`);
    return false;
  }
  stopIfCancelled(ctx.signal);
  const pr = await github.createPullRequest(repo, {
    source,
    target,
    title: `Merge ${source} into ${target}`,
    body: [
      listed(`${diff.ahead} commit${diff.ahead === 1 ? '' : 's'}`, diff.commits),
      listed(`${diff.files.length}${diff.files.length >= 300 ? '+' : ''} file${diff.files.length === 1 ? '' : 's'}`, diff.files),
    ]
      .filter(Boolean)
      .join('\n\n'),
  });
  Object.assign(result, { prNumber: pr.number, prUrl: pr.url });
  log('success', `Created pull request #${pr.number}`);
  ctx.save();
  return true;
}

/**
 * Merges a pull request on GitHub, in the way the repository allows. GitHub's rules are never
 * bypassed, even when this account could: a blocked pull request is reported.
 */
export async function mergePullRequest(
  repo: string,
  result: RepoMergeResult,
  opts: { justCreated: boolean },
  ctx: RunContext
): Promise<void> {
  const { github, log, signal } = ctx;
  const number = result.prNumber!;
  const hold = (status: 'conflict' | 'blocked', reason: string) => {
    result.status = status;
    result.error = reason;
    log('warning', `Skipped #${number}. ${reason}`);
  };

  const settings = await github.getRepository(repo);
  if (!settings) throw new Error(`Your GitHub account can't open ${repo}.`);
  if (!settings.canPush) throw new Error(`Your GitHub account can't merge in ${repo}: it has no write access.`);

  log('info', `Checking pull request #${number}`);
  // A new pull request first looks fine: its checks need a moment to start.
  if (opts.justCreated) await wait(pollMs() * 3, signal);

  let refused = '';
  let refusals = 0;
  let undecided = 0;
  let waitedFrom = 0;
  let settling = opts.justCreated ? 30 : 0;
  for (;;) {
    stopIfCancelled(signal);
    const pr = await github.readPullRequest(repo, number);
    result.prTitle = pr.title;
    if (pr.merged) {
      result.status = 'merged';
      result.stage = 3;
      return log('success', `Pull request #${number} is already merged`);
    }
    if (!pr.open) throw new Error(`Pull request #${number} is closed.`);
    if (pr.target !== result.target) throw new Error(`Pull request #${number} now merges into ${pr.target}, not ${result.target}. Nothing was merged.`);
    if (pr.mergeable === null || pr.state === 'unknown') {
      if (++undecided > 20) return hold('blocked', 'GitHub is still checking it for conflicts. Try again in a minute.');
      await wait(pollMs(), signal);
      continue;
    }
    undecided = 0;
    if (!pr.mergeable || pr.state === 'dirty') return hold('conflict', `This pull request has conflicts with ${pr.target}. Please resolve them on your own, then merge it again.`);
    if (refusals > 2) return hold('blocked', `GitHub refused to merge it: ${refused}`);

    result.stage = 1;
    ctx.save();
    if (pr.draft) return hold('blocked', 'It is a draft. Mark it as ready for review on GitHub first.');
    if (pr.state === 'behind') return hold('blocked', `Its branch is behind ${pr.target}, and this repository wants it up to date. Click "Update branch" on GitHub.`);
    if (pr.state === 'blocked' || pr.state === 'unstable') {
      const { checks, review } = await github.readChecks(repo, number);
      const blocked = pr.state === 'blocked';
      if (blocked && review === 'required') return hold('blocked', 'It still needs an approving review.');
      if (blocked && review === 'changes_requested') return hold('blocked', 'A reviewer asked for changes.');
      if (checks === 'running') {
        if (!waitedFrom) {
          waitedFrom = Date.now();
          log('info', `Waiting for the checks of #${number} to finish`);
        }
        if (Date.now() - waitedFrom > MAX_CHECK_WAIT_MS) return hold('blocked', 'Its checks are still running after 15 minutes. Try again when they finish.');
        await wait(pollMs() * 4, signal);
        continue;
      }
      if (checks === 'failed') return hold('blocked', 'Some of its checks failed.');
      // Required checks of a new pull request take a while to show up.
      if (blocked && settling-- > 0) {
        await wait(pollMs(), signal);
        continue;
      }
      if (blocked) return hold('blocked', `The rules of ${pr.target} on GitHub are not met yet.`);
    }

    result.stage = 2;
    ctx.save();
    stopIfCancelled(signal);
    const merged = await github.mergePullRequest(repo, number, settings.mergeMethods[0] ?? 'merge', pr.headSha);
    if ('commit' in merged) {
      Object.assign(result, { status: 'merged', stage: 3, mergeCommit: merged.commit, prMerged: true });
      return log('success', `Merged pull request #${number} into ${pr.target}`);
    }
    // Often the merge before this one: GitHub needs a moment to see the new target. Look again.
    refused = merged.refused;
    refusals++;
    await wait(pollMs(), signal);
  }
}
